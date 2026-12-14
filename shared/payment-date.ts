/**
 * Data de pagamento dos repasses (landlord_transfers.paid_at), horário de Brasília.
 *
 * Pagamento manual sem horário é gravado como meia-noite UTC do dia informado.
 * Converter esse valor para o fuso local mostraria 21:00 do dia ANTERIOR, então
 * meia-noite UTC exata significa "só a data, horário não informado".
 */
const TIME_ZONE = "America/Sao_Paulo";
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const TIME_ONLY = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isDateOnlyPayment(value: Date | string): boolean {
  return new Date(value).getTime() % 86_400_000 === 0;
}

/** Monta o paid_at a partir da data (AAAA-MM-DD) e do horário opcional (HH:MM) de Brasília. */
export function buildPaymentDate(date: string, time?: string | null): Date {
  if (!DATE_ONLY.test(date)) throw new Error("Data de pagamento inválida");
  const midnightUtc = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(midnightUtc.getTime()) || midnightUtc.toISOString().slice(0, 10) !== date) {
    throw new Error("Data de pagamento inválida");
  }
  if (!time) return midnightUtc;
  if (!TIME_ONLY.test(time)) throw new Error("Horário de pagamento inválido");
  // 1 ms a mais: 21:00 em Brasília é meia-noite UTC e seria lido como "sem horário".
  return new Date(`${date}T${time}:00.001-03:00`);
}

/** Dia do pagamento em AAAA-MM-DD. */
export function paymentDay(value: Date | string): string {
  return new Date(value).toLocaleDateString("en-CA", {
    timeZone: isDateOnlyPayment(value) ? "UTC" : TIME_ZONE,
  });
}

/** Horário do pagamento em HH:MM, ou "" quando não foi informado. */
export function paymentTime(value: Date | string): string {
  if (isDateOnlyPayment(value)) return "";
  return new Date(value).toLocaleTimeString("pt-BR", { timeZone: TIME_ZONE, hour: "2-digit", minute: "2-digit" });
}

export function formatPaymentDate(value: Date | string): string {
  return paymentDay(value).split("-").reverse().join("/");
}

/** "14/12/2026 às 10:35", ou só "14/12/2026" quando não há horário. */
export function formatPaymentDateTime(value: Date | string): string {
  const time = paymentTime(value);
  return time ? `${formatPaymentDate(value)} às ${time}` : formatPaymentDate(value);
}
