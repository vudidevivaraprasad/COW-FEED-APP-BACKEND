const test = require('node:test');
const assert = require('node:assert/strict');
const { DeleteObjectsCommand, PutObjectCommand, S3Client } = require('@aws-sdk/client-s3');
const { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');
const { SecretsManagerClient } = require('@aws-sdk/client-secrets-manager');

process.env.ORDERS_TABLE = 'test-orders';
process.env.PRODUCTS_TABLE = 'test-products';
process.env.EMAILJS_SERVICE_ID = 'service-test';
process.env.EMAILJS_TEMPLATE_ID = 'template-test';
process.env.EMAILJS_PUBLIC_KEY = 'public-test';
process.env.EMAILJS_PRIVATE_KEY_SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:test';
process.env.PRODUCT_IMAGES_BUCKET = 'test-product-images';
process.env.AWS_ACCESS_KEY_ID = 'test-access-key';
process.env.AWS_SECRET_ACCESS_KEY = 'test-secret-key';
process.env.AWS_REGION = 'us-east-1';
const { handler } = require('../src/api');

const catalog = [{
  id: 'product-1', name: 'Cow Feed', description: 'Daily feed.', size: 25, sizeUnit: 'kg',
  packageLabel: 'bag', pricePaise: 125000, stock: 10, status: 'active',
}];

test('creates an order with trusted catalog prices and snapshots in pending status', async (context) => {
  const commands = [];
  context.mock.method(DynamoDBDocumentClient.prototype, 'send', async (request) => {
    commands.push(request);
    return request instanceof GetCommand ? { Item: catalog[0] } : {};
  });
  const result = await handler({ routeKey: 'POST /orders', body: JSON.stringify({
    customer: { name: 'Sita', village: 'Palem', mandal: 'Nellore', mobile: '9876543210' },
    items: [{ productId: 'product-1', quantity: 2, pricePaise: 1 }],
  }) });
  assert.equal(result.statusCode, 201);
  const command = commands.find((request) => request instanceof PutCommand);
  assert.ok(command);
  assert.equal(command.input.Item.status, 'pending');
  assert.equal(command.input.Item.items[0].name, 'Cow Feed');
  assert.equal(command.input.Item.items[0].unitPricePaise, 125000);
  assert.equal(command.input.Item.totalPaise, 250000);
  const productRead = commands.find((request) => request instanceof GetCommand);
  assert.equal(productRead.input.ConsistentRead, true);
  const body = JSON.parse(result.body);
  assert.equal(body.totalPaise, 250000);
  assert.equal(body.items[0].lineTotalPaise, 250000);
});

test('sends backend email fallback from the saved order and records its status', async (context) => {
  const id = '12345678-1234-1234-1234-123456789012';
  const commands = [];
  context.mock.method(DynamoDBDocumentClient.prototype, 'send', async (request) => {
    commands.push(request);
    return request instanceof GetCommand ? {
      Item: {
        id,
        customer: { name: 'Sita', mobile: '9876543210', village: 'Palem', mandal: 'Nellore' },
        items: [{ name: 'Cow Feed', size: 25, sizeUnit: 'kg', packageLabel: 'bag', quantity: 2, unitPricePaise: 125000, lineTotalPaise: 250000 }],
        totalPaise: 250000,
      },
    } : {};
  });
  let emailPayload;
  context.mock.method(globalThis, 'fetch', async (_url, options) => {
    emailPayload = JSON.parse(options.body);
    return { ok: true };
  });
  context.mock.method(SecretsManagerClient.prototype, 'send', async () => ({ SecretString: 'private-test' }));

  const result = await handler({
    routeKey: 'POST /orders/{id}/email-fallback',
    pathParameters: { id },
  });

  assert.equal(result.statusCode, 200);
  assert.equal(emailPayload.template_params.order_total, '₹2,500.00');
  assert.equal(emailPayload.template_params.order_items, 'Cow Feed (25 kg / bag) × 2 @ ₹1,250.00 each = ₹2,500.00');
  assert.equal(commands.filter((request) => request instanceof UpdateCommand).length, 2);
});

test('rejects invalid orders before writing', async (context) => {
  const commands = [];
  context.mock.method(DynamoDBDocumentClient.prototype, 'send', async (request) => { commands.push(request); return {}; });
  const result = await handler({ routeKey: 'POST /orders', body: '{}' });
  assert.equal(result.statusCode, 400);
  assert.equal(commands.some((request) => request instanceof PutCommand), false);
});

test('rejects JSON null as an invalid order', async (context) => {
  context.mock.method(DynamoDBDocumentClient.prototype, 'send', async () => ({}));
  const result = await handler({ routeKey: 'POST /orders', body: 'null' });
  assert.equal(result.statusCode, 400);
});

test('lists only active products for the storefront', async (context) => {
  context.mock.method(DynamoDBDocumentClient.prototype, 'send', async () => ({
    Items: [...catalog, { ...catalog[0], id: 'inactive', status: 'inactive' }],
  }));
  const result = await handler({ routeKey: 'GET /products' });
  assert.equal(result.statusCode, 200);
  const body = JSON.parse(result.body);
  assert.equal(body.products.length, 1);
  assert.equal(body.products[0].id, 'product-1');
  assert.equal(body.products[0].catalog, undefined);
  assert.equal(body.products[0].stock, 10);
});

test('rejects quantities exceeding current stock before writing an order', async (context) => {
  const commands = [];
  context.mock.method(DynamoDBDocumentClient.prototype, 'send', async (request) => {
    commands.push(request);
    return request instanceof GetCommand ? { Item: catalog[0] } : {};
  });
  const result = await handler({ routeKey: 'POST /orders', body: JSON.stringify({
    customer: { name: 'Sita', village: 'Palem', mandal: 'Nellore', mobile: '9876543210' },
    items: [{ productId: 'product-1', quantity: 11 }],
  }) });
  assert.equal(result.statusCode, 400);
  assert.match(JSON.parse(result.body).message, /not have enough stock/);
  assert.equal(commands.some((request) => request instanceof PutCommand), false);
});

test('creates admin products with a generated ID and catalog index key', async (context) => {
  let command;
  context.mock.method(DynamoDBDocumentClient.prototype, 'send', async (request) => { command = request; return {}; });
  const result = await handler({ routeKey: 'POST /admin/products', body: JSON.stringify({
    name: 'Mineral Mixture', description: '', size: 5, sizeUnit: 'kg', packageLabel: 'pack', price: 400,
  }) });
  assert.equal(result.statusCode, 201);
  assert.ok(command instanceof PutCommand);
  assert.equal(command.input.Item.catalog, 'products');
  assert.equal(command.input.Item.pricePaise, 40000);
});

test('updates product details and can deactivate the product', async (context) => {
  const commands = [];
  context.mock.method(DynamoDBDocumentClient.prototype, 'send', async (request) => {
    commands.push(request);
    if (request instanceof GetCommand) return { Item: { id: '12345678-1234-1234-1234-123456789012', images: [] } };
    return { Attributes: { id: '12345678-1234-1234-1234-123456789012', name: 'Cow Feed', status: 'inactive', stock: 7, images: [] } };
  });
  const result = await handler({
    routeKey: 'PATCH /admin/products/{id}',
    pathParameters: { id: '12345678-1234-1234-1234-123456789012' },
    body: JSON.stringify({
      name: 'Cow Feed', description: '', size: 25, sizeUnit: 'kg', packageLabel: 'bag', price: 1250, stock: 7, images: [], status: 'inactive',
    }),
  });
  assert.equal(result.statusCode, 200);
  const command = commands.find((request) => request instanceof UpdateCommand);
  assert.ok(command instanceof UpdateCommand);
  assert.equal(command.input.ExpressionAttributeValues[':status'], 'inactive');
  assert.equal(command.input.ExpressionAttributeValues[':stock'], 7);
  assert.match(command.input.ConditionExpression, /attribute_exists/);
});

test('cleans up newly uploaded images when the product update fails', async (context) => {
  const commands = [];
  context.mock.method(S3Client.prototype, 'send', async (request) => { commands.push(request); return {}; });
  context.mock.method(DynamoDBDocumentClient.prototype, 'send', async (request) => {
    if (request instanceof GetCommand) return { Item: { id: '12345678-1234-1234-1234-123456789012', images: [] } };
    throw new Error('DynamoDB unavailable');
  });
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/Jx8AAAAASUVORK5CYII=';
  const result = await handler({
    routeKey: 'PATCH /admin/products/{id}',
    pathParameters: { id: '12345678-1234-1234-1234-123456789012' },
    body: JSON.stringify({
      name: 'Cow Feed', description: '', size: 25, sizeUnit: 'kg', packageLabel: 'bag',
      price: 1250, stock: 7, images: [{ data: png, contentType: 'image/png' }],
    }),
  });
  assert.equal(result.statusCode, 500);
  assert.ok(commands.some((request) => request instanceof PutObjectCommand));
  assert.ok(commands.some((request) => request instanceof DeleteObjectsCommand));
});

test('queries pending by default and supports pagination', async (context) => {
  let command;
  context.mock.method(DynamoDBDocumentClient.prototype, 'send', async (request) => {
    command = request;
    return { Items: [{ id: 'one' }], LastEvaluatedKey: { id: 'one', status: 'pending', createdAt: '2026-01-01' } };
  });
  const result = await handler({ routeKey: 'GET /admin/orders' });
  assert.ok(command instanceof QueryCommand);
  assert.equal(command.input.ExpressionAttributeValues[':status'], 'pending');
  assert.equal(JSON.parse(result.body).orders.length, 1);
  assert.ok(JSON.parse(result.body).nextCursor);
});

test('marks only existing pending orders as delivered', async (context) => {
  const id = '12345678-1234-1234-1234-123456789012';
  let command;
  context.mock.method(DynamoDBDocumentClient.prototype, 'send', async (request) => {
    if (request instanceof GetCommand) return { Item: { id, status: 'pending', items: [{ productId: 'product-1', quantity: 2 }] } };
    command = request;
    return {};
  });
  const result = await handler({ routeKey: 'PATCH /admin/orders/{id}/delivered', pathParameters: { id } });
  assert.equal(result.statusCode, 200);
  assert.ok(command instanceof TransactWriteCommand);
  assert.equal(command.input.TransactItems.length, 2);
  assert.match(command.input.TransactItems[0].Update.ConditionExpression, /:pending/);
  assert.match(command.input.TransactItems[1].Update.ConditionExpression, /#stock >= :quantity/);
  assert.equal(command.input.TransactItems[1].Update.ExpressionAttributeValues[':quantity'], 2);
});

test('does not deliver an order when a product has insufficient stock', async (context) => {
  const id = '12345678-1234-1234-1234-123456789012';
  context.mock.method(DynamoDBDocumentClient.prototype, 'send', async (request) => {
    if (request instanceof GetCommand) return { Item: { id, status: 'pending', items: [{ productId: 'product-1', quantity: 3 }] } };
    const error = new Error('transaction cancelled');
    error.name = 'TransactionCanceledException';
    throw error;
  });
  const result = await handler({ routeKey: 'PATCH /admin/orders/{id}/delivered', pathParameters: { id } });
  assert.equal(result.statusCode, 409);
  assert.match(JSON.parse(result.body).message, /Insufficient stock/);
});

test('stores product images privately and returns a signed catalog image URL', async (context) => {
  let putObject;
  let storedProduct;
  context.mock.method(S3Client.prototype, 'send', async (request) => {
    assert.ok(request instanceof PutObjectCommand);
    putObject = request;
    return {};
  });
  context.mock.method(DynamoDBDocumentClient.prototype, 'send', async (request) => {
    if (request instanceof PutCommand) storedProduct = request.input.Item;
    return {};
  });
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/Jx8AAAAASUVORK5CYII=';
  const result = await handler({ routeKey: 'POST /admin/products', body: JSON.stringify({
    name: 'Mineral Mixture', description: '', size: 5, sizeUnit: 'kg', packageLabel: 'pack', price: 400, stock: 9,
    images: [{ data: png, contentType: 'image/png' }],
  }) });
  assert.equal(result.statusCode, 201);
  assert.equal(putObject.input.Bucket, 'test-product-images');
  assert.equal(putObject.input.ContentType, 'image/png');
  assert.equal(storedProduct.stock, 9);
  assert.equal(storedProduct.images.length, 1);
  assert.match(JSON.parse(result.body).product.images[0].url, /X-Amz-Signature=/);
});

test('rejects unsupported image content and more than two images before upload', async (context) => {
  let uploads = 0;
  context.mock.method(S3Client.prototype, 'send', async () => { uploads++; return {}; });
  const product = { name: 'Feed', description: '', size: 25, sizeUnit: 'kg', packageLabel: 'bag', price: 10, stock: 1 };
  const invalidType = await handler({ routeKey: 'POST /admin/products', body: JSON.stringify({ ...product, images: [{ data: 'aW1hZ2U=', contentType: 'image/svg+xml' }] }) });
  assert.equal(invalidType.statusCode, 400);
  const tooMany = await handler({ routeKey: 'POST /admin/products', body: JSON.stringify({ ...product, images: [{}, {}, {}] }) });
  assert.equal(tooMany.statusCode, 400);
  assert.equal(uploads, 0);
});