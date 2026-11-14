// Faz e Conta: regras puras para processar mensalidades recorrentes.
// Este módulo não executa gravações; a ativação exige persistência e autenticação.
export const NOTION_PAYMENTS_SOURCE = 'collection://365f9483-ef54-80cf-a5b8-000b5ae779ac';
export const NOTION_SUBSCRIBERS_SOURCE = 'collection://35cf9483-ef54-8008-aaa6-000bc9d63069';
export const PAID_STATUSES = new Set(['CONFIRMED', 'RECEIVED']);
export const SHIPPING_QUEUE_STATUS = 'Na fila';

export function eligibleMonthlyPayment(payment, activatedAt) {
  if (!payment || !/^pay_[A-Za-z0-9]+$/.test(payment.id || '')) return false;
  if (!payment.subscription || !payment.customer) return false;
  if (!PAID_STATUSES.has(payment.status) || payment.deleted || payment.refunds?.length) return false;
  const paidAt = payment.confirmedDate || payment.paymentDate || payment.clientPaymentDate;
  if (!paidAt || !activatedAt) return false;
  const instant = Date.parse(paidAt.length === 10 ? paidAt + 'T00:00:00-03:00' : paidAt);
  return Number.isFinite(instant) && instant >= Date.parse(activatedAt);
}

export function buildShipmentDraft(payment, notionSubscriberPageId) {
  if (!payment?.id || !notionSubscriberPageId) throw new Error('Cobrança e assinante são obrigatórios.');
  return {
    asaasPaymentId: payment.id, // chave única; validar também no banco antes de gravar
    asaasSubscriptionId: payment.subscription,
    asaasCustomerId: payment.customer,
    notionSubscriberPageId,
    amount: payment.value,
    financialStatus: 'Aprovado',
    shippingStatus: SHIPPING_QUEUE_STATUS,
    paymentDate: payment.confirmedDate || payment.paymentDate || payment.clientPaymentDate
  };
}

// Pré-condições para produção:
// 1. Mapear customer/subscription do Asaas para a relação Assinante do Notion.
// 2. Adicionar propriedade ID Asaas na base Pagamentos, sem alterar ID MP.
// 3. Implementar criação idempotente com trava persistente (webhook pode repetir).
// 4. Validar assinatura do webhook Asaas e configurar evento de confirmação.
// 5. Configurar marco zero, credenciais e ambiente de produção explicitamente.
// 6. Não importar cobranças anteriores ao marco zero.
