const test = require('node:test');
const assert = require('node:assert/strict');
const { SecretsManagerClient } = require('@aws-sdk/client-secrets-manager');
const { createTemplateParams, sendOrderNotification } = require('../src/email-notification');

const order = {
  id: 'order-123',
  customer: { name: ' Sita ', mobile: '9876543210', village: 'Palem', mandal: 'Nellore' },
  items: [
    { name: 'Cow Feed', size: 25, sizeUnit: 'kg', packageLabel: 'bag', quantity: 2, unitPricePaise: 125000, lineTotalPaise: 250000 },
    { name: 'Calcu Liquid', size: 1, sizeUnit: 'L', packageLabel: 'bottle', quantity: 1, unitPricePaise: 25000, lineTotalPaise: 25000 },
  ],
  totalPaise: 275000,
};

test('creates the same priced EmailJS variables for multiple order items', () => {
  const params = createTemplateParams(order);
  assert.equal(params.order_items, [
    'Cow Feed (25 kg / bag) × 2 @ ₹1,250.00 each = ₹2,500.00',
    'Calcu Liquid (1 L / bottle) × 1 @ ₹250.00 each = ₹250.00',
  ].join('\n'));
  assert.equal(params.order_total, '₹2,750.00');
  assert.equal(params.customer_name, 'Sita');
});

test('sends through the configured EmailJS service and template', async (context) => {
  const original = {
    serviceId: process.env.EMAILJS_SERVICE_ID,
    templateId: process.env.EMAILJS_TEMPLATE_ID,
    publicKey: process.env.EMAILJS_PUBLIC_KEY,
    secretArn: process.env.EMAILJS_PRIVATE_KEY_SECRET_ARN,
  };
  process.env.EMAILJS_SERVICE_ID = 'service-test';
  process.env.EMAILJS_TEMPLATE_ID = 'template-test';
  process.env.EMAILJS_PUBLIC_KEY = 'public-test';
  process.env.EMAILJS_PRIVATE_KEY_SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:test';
  let request;
  context.mock.method(SecretsManagerClient.prototype, 'send', async () => ({ SecretString: 'private-test' }));
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    request = { url, options };
    return { ok: true };
  });

  try {
    await sendOrderNotification(order);
    assert.equal(request.url, 'https://api.emailjs.com/api/v1.0/email/send');
    const body = JSON.parse(request.options.body);
    assert.equal(body.service_id, 'service-test');
    assert.equal(body.template_id, 'template-test');
    assert.equal(body.user_id, 'public-test');
    assert.equal(body.accessToken, 'private-test');
    assert.equal(body.template_params.order_total, '₹2,750.00');
  } finally {
    if (original.serviceId === undefined) delete process.env.EMAILJS_SERVICE_ID;
    else process.env.EMAILJS_SERVICE_ID = original.serviceId;
    if (original.templateId === undefined) delete process.env.EMAILJS_TEMPLATE_ID;
    else process.env.EMAILJS_TEMPLATE_ID = original.templateId;
    if (original.publicKey === undefined) delete process.env.EMAILJS_PUBLIC_KEY;
    else process.env.EMAILJS_PUBLIC_KEY = original.publicKey;
    if (original.secretArn === undefined) delete process.env.EMAILJS_PRIVATE_KEY_SECRET_ARN;
    else process.env.EMAILJS_PRIVATE_KEY_SECRET_ARN = original.secretArn;
  }
});
