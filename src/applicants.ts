import { connectToMongo } from "./mongoInit";
import {
  ApplicantDoc,
  createVisit,
  dateForDaysAhead,
  getSlots,
  isFatalBookingError,
  Lang,
  VisitPayload,
} from "./booking";

export type Applicant = {
  chatId: number;
  isApostille: boolean;
  isPreliminaryCertification: boolean;
  surname: string;
  firstName: string;
  secondName?: string;
  docs: ApplicantDoc[];
  lang: Lang;
  autoBook: boolean;
  booked?: boolean;
  bookedAt?: string;
  bookedInfo?: string;
  createdAt: string;
  updatedAt: string;
};

const collection = async () => (await connectToMongo()).applicants;

export const getApplicant = async (
  chatId: number
): Promise<Applicant | null> => {
  const applicants = await collection();
  return (await applicants.findOne({ chatId })) as Applicant | null;
};

export const upsertApplicant = async (
  applicant: Omit<Applicant, "createdAt" | "updatedAt">
): Promise<void> => {
  const applicants = await collection();
  const now = new Date().toISOString();
  await applicants.updateOne(
    { chatId: applicant.chatId },
    {
      $set: { ...applicant, updatedAt: now },
      $setOnInsert: { createdAt: now },
    },
    { upsert: true }
  );
};

export const setAutoBook = async (
  chatId: number,
  autoBook: boolean
): Promise<void> => {
  const applicants = await collection();
  await applicants.updateOne(
    { chatId },
    { $set: { autoBook, updatedAt: new Date().toISOString() } }
  );
};

export const markBooked = async (
  chatId: number,
  bookedInfo: string
): Promise<void> => {
  const applicants = await collection();
  await applicants.updateOne(
    { chatId },
    {
      $set: {
        booked: true,
        bookedInfo,
        bookedAt: new Date().toISOString(),
        autoBook: false,
        updatedAt: new Date().toISOString(),
      },
    }
  );
};

export const deleteApplicant = async (chatId: number): Promise<void> => {
  const applicants = await collection();
  await applicants.deleteOne({ chatId });
};

const buildPayload = (
  applicant: Applicant,
  date: string,
  slotUnitId: string
): VisitPayload => {
  const payload: VisitPayload = {
    isApostille: applicant.isApostille,
    isPreliminaryCertification: applicant.isPreliminaryCertification,
    surname: applicant.surname,
    firstName: applicant.firstName,
    docs: applicant.docs.map(({ docType, docNumber, docName }) => ({
      docType,
      docNumber,
      ...(docName ? { docName } : {}),
    })),
    dateVisit: date,
    slotUnitId,
  };
  if (applicant.secondName) payload.secondName = applicant.secondName;
  return payload;
};

export type BookOutcome =
  | { ok: true; info: string }
  | { ok: false; fatal: boolean; message: string };

// Scans the next `days` days for the earliest available slot and books it.
export const findAndBook = async (
  applicant: Applicant,
  days: number
): Promise<BookOutcome> => {
  const numberOfDocs = applicant.docs.length || 1;

  for (let i = 0; i < days; i++) {
    const date = dateForDaysAhead(i);

    let slots;
    try {
      slots = await getSlots(date, numberOfDocs, applicant.lang);
    } catch (error) {
      console.error(`getSlots failed for ${date}:`, error);
      continue;
    }

    for (const slot of slots) {
      const result = await createVisit(
        buildPayload(applicant, date, slot.id),
        applicant.lang
      );

      if (result.ok) {
        return { ok: true, info: `${date} ${slot.time}` };
      }

      // Bad applicant data — stop trying entirely.
      if (isFatalBookingError(result.errorCode)) {
        return { ok: false, fatal: true, message: result.message };
      }

      // Slot taken / date unavailable — try the next slot or day.
    }
  }

  return { ok: false, fatal: false, message: "Свободных слотов не найдено." };
};
