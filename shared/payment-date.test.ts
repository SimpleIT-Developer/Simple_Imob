import test from "node:test";
import assert from "node:assert/strict";
import { buildPaymentDate, formatPaymentDate, formatPaymentDateTime, paymentDay, paymentTime } from "./payment-date";

test("pagamento antigo gravado só com a data mostra o dia certo e nenhum horário", () => {
  assert.equal(formatPaymentDateTime("2026-12-14T00:00:00.000Z"), "14/12/2026");
  assert.equal(formatPaymentDate("2026-12-14T00:00:00.000Z"), "14/12/2026");
});

test("pagamento com horário mostra o horário de Brasília", () => {
  assert.equal(formatPaymentDateTime(buildPaymentDate("2026-12-14", "10:35")), "14/12/2026 às 10:35");
  assert.equal(formatPaymentDateTime("2026-12-11T14:24:54.900Z"), "11/12/2026 às 11:24");
});

test("à noite continua no mesmo dia, inclusive às 21:00", () => {
  for (const time of ["00:00", "20:59", "21:00", "23:59"]) {
    const paidAt = buildPaymentDate("2026-12-31", time);
    assert.equal(paymentDay(paidAt), "2026-12-31");
    assert.equal(paymentTime(paidAt), time);
  }
});

test("recusa data e horário inválidos", () => {
  assert.throws(() => buildPaymentDate("2026-02-31"));
  assert.throws(() => buildPaymentDate("14/12/2026"));
  assert.throws(() => buildPaymentDate("2026-12-14", "25:00"));
});
