const EMAILJS_URL = 'https://api.emailjs.com/api/v1.0/email/send';
const rupeeFormatter = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function formatPrice(paise) {
  return rupeeFormatter.format(paise / 100);
}

function createTemplateParams(order) {
  return {
    subject: 'New feed order',
    order_id: order.id,
    customer_name: order.customer.name.trim(),
    mobile: order.customer.mobile.trim(),
    village: order.customer.village.trim(),
    mandal: order.customer.mandal.trim(),
    order_items: order.items.map((item) => {
      const packageDetails = item.size !== undefined && item.sizeUnit
        ? `${item.size} ${item.sizeUnit}${item.packageLabel ? ` / ${item.packageLabel}` : ''}`
        : item.packageLabel || 'package';
      return `${item.name} (${packageDetails}) × ${item.quantity} @ ${formatPrice(item.unitPricePaise)} each = ${formatPrice(item.lineTotalPaise)}`;
    }).join('\n'),
    order_total: formatPrice(order.totalPaise),
  };
}

async function sendOrderNotification(order) {
  const { EMAILJS_SERVICE_ID: serviceId, EMAILJS_TEMPLATE_ID: templateId, EMAILJS_PUBLIC_KEY: publicKey } = process.env;
  if (!serviceId || !templateId || !publicKey) throw new Error('Backend EmailJS configuration is incomplete.');

  const result = await fetch(EMAILJS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      service_id: serviceId,
      template_id: templateId,
      user_id: publicKey,
      template_params: createTemplateParams(order),
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (!result.ok) {
    const detail = (await result.text()).slice(0, 300);
    throw new Error(`EmailJS returned ${result.status}${detail ? `: ${detail}` : ''}`);
  }
}

module.exports = { createTemplateParams, sendOrderNotification };
