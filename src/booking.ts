// Reverse-engineered DKKO booking API client.
// Frontend uses Google reCAPTCHA v2 only as a client-side gate to enable the
// submit button — the captcha token is NEVER sent to the backend, so the only
// auth required is the static X-API-TOKEN.

const API_BASE = process.env.DKKO_API_BASE || "https://api.dkko.edu.gov.by/api";
const API_TOKEN =
  process.env.DKKO_API_TOKEN || "ec6aab37-f042-4f9d-baaf-bf8069124976";

const REQUEST_TIMEOUT_MS = 60000;

export type Lang = "RU" | "EN" | "BY";

export type DocType = {
  id: number;
  names: Record<string, string>;
};

export type ApiSlot = {
  id: string;
  time: string;
};

export type ApplicantDoc = {
  docType: number;
  docNumber: string;
  docName?: string;
};

// docType id that requires a free-text document name (frontend: Wx = 6).
export const DOC_TYPE_REQUIRING_NAME = 6;

export type VisitPayload = {
  isApostille: boolean;
  isPreliminaryCertification: boolean;
  surname: string;
  firstName: string;
  secondName?: string;
  docs: ApplicantDoc[];
  dateVisit: string; // yyyy-MM-dd
  slotUnitId: string;
};

const buildHeaders = (lang: Lang = "RU") => ({
  "Content-Type": "application/json",
  "X-API-TOKEN": API_TOKEN,
  Language: lang,
});

export const formatDate = (date: Date): string =>
  date.toISOString().substring(0, 10); // yyyy-MM-dd

export const dateForDaysAhead = (n: number): string => {
  const date = new Date();
  date.setDate(date.getDate() + n);
  return formatDate(date);
};

// GET /order-units/visits/docs -> DocType[]
export const getDocTypes = async (lang: Lang = "RU"): Promise<DocType[]> => {
  const res = await fetch(`${API_BASE}/order-units/visits/docs`, {
    headers: buildHeaders(lang),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = (await res.json()) as DocType[];
  return Array.isArray(data) ? data : [];
};

// GET /order-units/visits/slots?numberOfDocs=&date= -> { slots: ApiSlot[] }
export const getSlots = async (
  date: string,
  numberOfDocs: number,
  lang: Lang = "RU"
): Promise<ApiSlot[]> => {
  const url = `${API_BASE}/order-units/visits/slots?numberOfDocs=${numberOfDocs}&date=${date}`;
  const res = await fetch(url, {
    headers: buildHeaders(lang),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = (await res.json()) as { slots?: ApiSlot[] };
  return data?.slots || [];
};

export type CreateVisitResult =
  | { ok: true; data: unknown }
  | {
      ok: false;
      status: number;
      errorCode?: number;
      details?: Record<string, string>;
      message: string;
    };

// POST /items/visits -> creates the booking.
export const createVisit = async (
  payload: VisitPayload,
  lang: Lang = "RU"
): Promise<CreateVisitResult> => {
  const res = await fetch(`${API_BASE}/items/visits`, {
    method: "POST",
    headers: buildHeaders(lang),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const body = (await res.json().catch(() => null)) as
    | { errorCode?: number; details?: Record<string, string>; message?: string }
    | null;

  if (res.ok) {
    return { ok: true, data: body };
  }

  return {
    ok: false,
    status: res.status,
    errorCode: body?.errorCode,
    details: body?.details,
    message: describeError(body?.errorCode, body),
  };
};

// Error codes observed in the frontend onError handler.
const describeError = (
  errorCode?: number,
  body?: { details?: Record<string, string>; message?: string } | null
): string => {
  switch (errorCode) {
    case 100:
      return body?.details
        ? `Ошибка валидации: ${Object.values(body.details).join("; ")}`
        : "Ошибка валидации данных.";
    case 234:
      return "Уменьшите количество документов либо выберите другой день.";
    case 237:
      return "Выбранная дата недоступна.";
    default:
      return body?.message || `Ошибка записи (код ${errorCode ?? "?"}).`;
  }
};

// Errors that mean the applicant data itself is wrong — retrying won't help.
export const isFatalBookingError = (errorCode?: number): boolean =>
  errorCode === 100 || errorCode === 234;
