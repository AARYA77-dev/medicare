import { MedicineSchema } from "@/Schemas/MedicinsSchema";
import { AccessSchema } from "@/Schemas/AccessSchema";
import { DoseHistorySchema } from "@/Schemas/DoseHistorySchema";
import { Types } from "mongoose";
import { NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import dbConnect from "@/lib/dbConnect";
import { cancelMedicineNotifications, scheduleMedicineNotifications } from "@/lib/notificationScheduling";
import { decreaseQuantity, hasNoQuantity, hasNoQuantityForDose } from "@/lib/medicineQuantity";

const SECRET = process.env.NEXTAUTH_SECRET;

type Context = {
  params: Promise<{ id: string }>;
};

/** Returns null if no access, or the role ('owner' | 'readonly' | 'collaborator' | 'admin') */
async function getEffectiveRole(
  requesterId: string,
  medicine: { userId: Types.ObjectId | string }
): Promise<string | null> {
  const ownerId = String(medicine.userId);
  if (ownerId === requesterId) return 'owner';

  const access = await AccessSchema.findOne({
    ownerId,
    collaboratorId: requesterId,
  });
  return access?.role || null;
}

export async function GET(request: NextRequest, context: Context) {
  const token = await getToken({ req: request, secret: SECRET });
  if (!token?.id) {
    return NextResponse.json({ message: "Unauthorized", success: false }, { status: 401 });
  }

  let data = null;
  try {
    const { id } = await context.params;
    await dbConnect();
    // Try own record first
    data = await MedicineSchema.findOne({ _id: id, userId: token.id });
    // If not found, check if it belongs to an owner who granted access
    if (!data) {
      const med = await MedicineSchema.findById(id);
      if (med) {
        const role = await getEffectiveRole(String(token.id), med);
        if (role) data = med;
      }
    }
  } catch (err) {
    console.log("Error", err);
  }
  return NextResponse.json({ result: data, success: true });
}

export async function DELETE(request: NextRequest, context: Context) {
  const token = await getToken({ req: request, secret: SECRET });
  if (!token?.id) {
    return NextResponse.json({ message: "Unauthorized", success: false }, { status: 401 });
  }

  try {
    const { id } = await context.params;
    await dbConnect();

    if (!Types.ObjectId.isValid(id)) {
      return NextResponse.json({ message: "Invalid ID", success: false }, { status: 400 });
    }

    const objectId = new Types.ObjectId(id);

    // Check if it's a medicine document
    const med = await MedicineSchema.findById(objectId);
    if (med) {
      const role = await getEffectiveRole(String(token.id), med);
      if (!role || (role !== 'owner' && role !== 'admin')) {
        return NextResponse.json({ message: "Access denied. Co-Manager role required to delete.", success: false }, { status: 403 });
      }
      await cancelMedicineNotifications(med.notificationMessageIds || []);
      await med.deleteOne();
      return NextResponse.json({ message: "Medicine deleted successfully", success: true, result: med });
    }

    // Otherwise treat as dose ID — find the medicine that contains this dose
    const ownerMed = await MedicineSchema.findOne({ "schedule.doses._id": objectId });
    if (!ownerMed) {
      return NextResponse.json({ message: "Dose not found", success: false }, { status: 404 });
    }
    const role = await getEffectiveRole(String(token.id), ownerMed);
    if (!role || !['owner', 'admin', 'collaborator'].includes(role)) {
      return NextResponse.json({ message: "Access denied.", success: false }, { status: 403 });
    }
    if (ownerMed.is_paused) {
      return NextResponse.json({ message: "Cannot mark a dose done while the medicine schedule is paused.", success: false }, { status: 409 });
    }
    let matchedEntry: { day: number; date: string } | null = null;
    let matchedDose: { _id?: unknown; dosage: string; time: string } | null = null;
    for (const entry of ownerMed.schedule) {
      const d = entry.doses.find((item: { _id?: unknown }) => String(item._id) === String(objectId));
      if (d) {
        matchedEntry = entry;
        matchedDose = d;
        break;
      }
    }

    const dose = matchedDose;
    if (dose && hasNoQuantityForDose(ownerMed.quantity, dose.dosage, ownerMed.dosage_pattern)) {
      return NextResponse.json({ message: "Cannot mark this dose done because its dosage quantity is zero.", success: false }, { status: 409 });
    }

    let historyItem = null;
    if (matchedDose) {
      try {
        historyItem = await DoseHistorySchema.create({
          userId: ownerMed.userId,
          actionBy: String(token.id),
          medicineId: String(ownerMed._id),
          medicineName: ownerMed.medicine_name,
          doseId: String(objectId),
          dayNumber: matchedEntry ? matchedEntry.day : 1,
          scheduledDate: matchedEntry ? matchedEntry.date : "",
          scheduledTime: matchedDose.time || "",
          dosage: matchedDose.dosage || "",
          status: 'completed',
          action: 'completed',
          takenAt: new Date(),
        });
      } catch (historyErr) {
        console.error("Failed to create dose history record:", historyErr);
      }
    }

    await cancelMedicineNotifications(ownerMed.notificationMessageIds || []);

    const nextQuantity = dose ? decreaseQuantity(ownerMed.quantity, dose.dosage, ownerMed.dosage_pattern) : ownerMed.quantity;
    const shouldPause = hasNoQuantity(nextQuantity);
    const result = await MedicineSchema.updateOne(
      { "schedule.doses._id": objectId },
      {
        $pull: { "schedule.$[].doses": { _id: objectId } },
        $set: {
          quantity: nextQuantity,
          ...(shouldPause ? { is_paused: true, paused_at: new Date() } : {}),
        },
      }
    );

    const result2 = await MedicineSchema.updateMany(
      { userId: ownerMed.userId },
      { $pull: { schedule: { doses: { $size: 0 } } } }
    );

    const deletedMedicineResult = await MedicineSchema.deleteMany({
      userId: ownerMed.userId,
      schedule: { $size: 0 },
    });

    if (shouldPause) {
      await cancelMedicineNotifications(ownerMed.notificationMessageIds || []);
    } else if (await MedicineSchema.exists({ _id: ownerMed._id })) {
      await scheduleMedicineNotifications(String(ownerMed._id));
    }

    const updatedMedicine = await MedicineSchema.findById(ownerMed._id);
    return NextResponse.json({
      message: "Dose deleted successfully",
      success: true,
      result,
      result2,
      deletedMedicineResult,
      updatedMedicine: updatedMedicine || null,
      historyItem: historyItem || null,
    });
  } catch (err) {
    console.error("Error", err);
    return NextResponse.json({ message: "Failed to delete", error: String(err) }, { status: 500 });
  }
}

export async function PUT(request: NextRequest, context: Context) {
  const token = await getToken({ req: request, secret: SECRET });
  if (!token?.id) {
    return NextResponse.json({ message: "Unauthorized", success: false }, { status: 401 });
  }

  try {
    const { id } = await context.params;
    if (!Types.ObjectId.isValid(id)) {
      return NextResponse.json({ success: false, message: "Invalid Medicine ID" }, { status: 400 });
    }

    const body = await request.json();
    await dbConnect();

    // Find the medicine and verify access
    const med = await MedicineSchema.findById(id);
    if (!med) {
      return NextResponse.json({ success: false, message: "Medicine not found" }, { status: 404 });
    }

    const role = await getEffectiveRole(String(token.id), med);
    if (!role || (role !== 'owner' && role !== 'admin')) {
      return NextResponse.json({ message: "Access denied. Co-Manager role required to edit.", success: false }, { status: 403 });
    }

    const cleanBody = { ...body };
    delete cleanBody._id;
    const quantityProvided = Object.prototype.hasOwnProperty.call(cleanBody, 'quantity');
    const shouldPause = quantityProvided && hasNoQuantity(cleanBody.quantity);
    const updateMedicine = await MedicineSchema.findByIdAndUpdate(
      id,
      { $set: { ...cleanBody, ...(shouldPause ? { is_paused: true, paused_at: new Date() } : {}) } },
      { new: true, runValidators: true }
    );
    if (shouldPause || updateMedicine?.is_paused) {
      await cancelMedicineNotifications(med.notificationMessageIds || []);
    } else {
      await scheduleMedicineNotifications(String(id), med.notificationMessageIds || []);
    }

    return NextResponse.json(
      { success: true, message: "Medicine updated successfully", result: updateMedicine },
      { status: 200 }
    );
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'name' in err && err.name === 'ValidationError') {
      return NextResponse.json({ success: false, message: (err as Error).message }, { status: 400 });
    }
    console.log("error", err);
    return NextResponse.json({ success: false, message: "Update failed", error: String(err) }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest, context: Context) {
  const token = await getToken({ req: request, secret: SECRET });
  if (!token?.id) {
    return NextResponse.json({ message: "Unauthorized", success: false }, { status: 401 });
  }

  try {
    const { id } = await context.params;
    if (!Types.ObjectId.isValid(id)) {
      return NextResponse.json({ success: false, message: "Invalid ID" }, { status: 400 });
    }

    const body = await request.json();
    const { dosage, doseId } = body;

    if (!dosage || typeof dosage !== "string" || !dosage.trim()) {
      return NextResponse.json(
        { success: false, message: "Valid dose strength (dosage) is required" },
        { status: 400 }
      );
    }

    const trimmedDosage = dosage.trim();
    // Normalize dosage format to include 'mg' if only numeric value provided
    const normalizedDosage = isNaN(Number(trimmedDosage))
      ? trimmedDosage
      : `${trimmedDosage}mg`;

    await dbConnect();

    const targetDoseIdStr = doseId || id;
    if (!Types.ObjectId.isValid(targetDoseIdStr)) {
      return NextResponse.json({ success: false, message: "Invalid Dose ID" }, { status: 400 });
    }
    const targetDoseObjectId = new Types.ObjectId(targetDoseIdStr);

    // Find medicine containing this dose
    let med = await MedicineSchema.findOne({ "schedule.doses._id": targetDoseObjectId });
    if (!med && Types.ObjectId.isValid(id)) {
      med = await MedicineSchema.findById(id);
    }

    if (!med) {
      return NextResponse.json({ success: false, message: "Dose or Medicine not found" }, { status: 404 });
    }

    const role = await getEffectiveRole(String(token.id), med);
    if (!role || !["owner", "admin", "collaborator"].includes(role)) {
      return NextResponse.json({ message: "Access denied.", success: false }, { status: 403 });
    }

    if (med.is_paused) {
      return NextResponse.json(
        { success: false, message: "Cannot edit dose strength while schedule is paused." },
        { status: 409 }
      );
    }

    let doseFound = false;
    for (const entry of med.schedule) {
      const targetDose = entry.doses.find(
        (d: { _id?: unknown }) => String(d._id) === String(targetDoseObjectId)
      );
      if (targetDose) {
        targetDose.dosage = normalizedDosage;
        doseFound = true;
        break;
      }
    }

    if (!doseFound) {
      return NextResponse.json({ success: false, message: "Dose not found in schedule" }, { status: 404 });
    }

    med.markModified("schedule");
    await med.save();

    return NextResponse.json({
      success: true,
      message: "Dose strength updated successfully",
      result: med,
    });
  } catch (err: unknown) {
    console.error("Error updating dose strength:", err);
    return NextResponse.json(
      { success: false, message: "Failed to update dose strength", error: String(err) },
      { status: 500 }
    );
  }
}