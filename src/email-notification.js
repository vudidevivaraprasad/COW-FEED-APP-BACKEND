const { GetSecretValueCommand, SecretsManagerClient } = require('@aws-sdk/client-secrets-manager');

const EMAILJS_URL = 'https://api.emailjs.com/api/v1.0/email/send';
const secretsManager = new SecretsManagerClient({});
const rupeeFormatter = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
let cachedPrivateKey = '';
let privateKeyExpiresAt = 0;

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

async function getEmailJsPrivateKey() {
  const secretArn = process.env.EMAILJS_PRIVATE_KEY_SECRET_ARN;
  if (!secretArn) throw new Error('Backend EmailJS private-key secret is not configured.');
  if (cachedPrivateKey && Date.now() < privateKeyExpiresAt) return cachedPrivateKey;

  const result = await secretsManager.send(new GetSecretValueCommand({ SecretId: secretArn }));
  const privateKey = result.SecretString?.trim();
  if (!privateKey || privateKey === 'REPLACE_WITH_EMAILJS_PRIVATE_KEY') {
    throw new Error('Set the EmailJS Private Key in the configured AWS Secrets Manager secret.');
  }
  cachedPrivateKey = privateKey;
  privateKeyExpiresAt = Date.now() + 5 * 60 * 1000;
  return privateKey;
}

async function sendOrderNotification(order) {
  const { EMAILJS_SERVICE_ID: serviceId, EMAILJS_TEMPLATE_ID: templateId, EMAILJS_PUBLIC_KEY: publicKey } = process.env;
  if (!serviceId || !templateId || !publicKey) throw new Error('Backend EmailJS configuration is incomplete.');
  const accessToken = await getEmailJsPrivateKey();

  const result = await fetch(EMAILJS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      service_id: serviceId,
      template_id: templateId,
      user_id: publicKey,
      accessToken,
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
