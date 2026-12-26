const { randomUUID } = require('node:crypto');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');
const { validateOrder } = require('./order-validation');
const { normalizeProductInput } = require('./product-validation');
const { deleteRemovedProductImages, productImagesForResponse, ProductImageError, saveProductImages } = require('./product-images');
const { sendOrderNotification } = require('./email-notification');

const database = DynamoDBDocumentClient.from(new DynamoDBClient(
  process.env.DYNAMODB_ENDPOINT ? { endpoint: process.env.DYNAMODB_ENDPOINT } : {},
));
const table = process.env.ORDERS_TABLE;
const productsTable = process.env.PRODUCTS_TABLE;
const response = (statusCode, body) => ({ statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
async function productForResponse({ catalog, images = [], stock = 0, ...product }) {
  return { ...product, stock, images: await productImagesForResponse(images) };
}
const MAX_EMAIL_FALLBACK_ATTEMPTS = 3;

async function loadProducts() {
  const products = [];
  let cursor;
  do {
    const result = await database.send(new QueryCommand({
      TableName: productsTable,
      IndexName: 'CatalogNameIndex',
      KeyConditionExpression: '#catalog = :catalog',
      ExpressionAttributeNames: { '#catalog': 'catalog' },
      ExpressionAttributeValues: { ':catalog': 'products' },
      ExclusiveStartKey: cursor,
    }));
    products.push(...(result.Items || []));
    cursor = result.LastEvaluatedKey;
  } while (cursor);
  return products;
}

async function loadProductsByIds(items) {
  const ids = Array.isArray(items)
    ? [...new Set(items.slice(0, 50)
      .filter((item) => item && typeof item.productId === 'string')
      .map((item) => item.productId))]
    : [];
  const results = await Promise.all(ids.map((id) => database.send(new GetCommand({
    TableName: productsTable,
    Key: { id },
    ConsistentRead: true,
  }))));
  return results.map((result) => result.Item).filter(Boolean);
}

function parseBody(body) {
  try {
    return JSON.parse(body || '{}');
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('Invalid JSON.');
    throw error;
  }
}

async function emailFallbackResponse(id) {
  const result = await database.send(new GetCommand({ TableName: table, Key: { id }, ConsistentRead: true }));
  const order = result.Item;
  if (!order) return response(404, { message: 'Order not found.' });
  if (order.emailFallbackStatus === 'sent') return response(200, { message: 'Order notification was already sent.' });
  if (order.emailFallbackStatus === 'sending') return response(202, { message: 'Order notification is already being sent.' });
  if (!Array.isArray(order.items) || !Number.isSafeInteger(order.totalPaise) || !order.customer) {
    return response(409, { message: 'This order does not contain the details required for an email notification.' });
  }
  if ((order.emailFallbackAttempts || 0) >= MAX_EMAIL_FALLBACK_ATTEMPTS) {
    return response(429, { message: 'The email fallback retry limit has been reached.' });
  }

  const now = new Date();
  try {
    await database.send(new UpdateCommand({
      TableName: table,
      Key: { id },
      UpdateExpression: 'SET #fallbackStatus = :sending, #fallbackStartedAt = :now ADD #fallbackAttempts :one',
      ConditionExpression: 'attribute_exists(id) AND (attribute_not_exists(#fallbackStatus) OR #fallbackStatus = :failed OR (#fallbackStatus = :sending AND #fallbackStartedAt < :staleBefore)) AND (attribute_not_exists(#fallbackAttempts) OR #fallbackAttempts < :maxAttempts)',
      ExpressionAttributeNames: {
        '#fallbackStatus': 'emailFallbackStatus',
        '#fallbackStartedAt': 'emailFallbackStartedAt',
        '#fallbackAttempts': 'emailFallbackAttempts',
      },
      ExpressionAttributeValues: {
        ':sending': 'sending',
        ':failed': 'failed',
        ':now': now.toISOString(),
        ':staleBefore': new Date(now.getTime() - 2 * 60 * 1000).toISOString(),
        ':one': 1,
        ':maxAttempts': MAX_EMAIL_FALLBACK_ATTEMPTS,
      },
    }));
  } catch (error) {
    if (error.name !== 'ConditionalCheckFailedException') throw error;
    const latest = await database.send(new GetCommand({ TableName: table, Key: { id }, ConsistentRead: true }));
    if (latest.Item?.emailFallbackStatus === 'sent') return response(200, { message: 'Order notification was already sent.' });
    if (latest.Item?.emailFallbackStatus === 'sending') return response(202, { message: 'Order notification is already being sent.' });
    return response(429, { message: 'The email fallback retry limit has been reached.' });
  }

  try {
    await sendOrderNotification(order);
  } catch (error) {
    console.error('Backend EmailJS fallback failed', error.message);
    try {
      await database.send(new UpdateCommand({
        TableName: table,
        Key: { id },
        UpdateExpression: 'SET #fallbackStatus = :failed REMOVE #fallbackStartedAt',
        ConditionExpression: '#fallbackStatus = :sending',
        ExpressionAttributeNames: {
          '#fallbackStatus': 'emailFallbackStatus',
          '#fallbackStartedAt': 'emailFallbackStartedAt',
        },
        ExpressionAttributeValues: { ':failed': 'failed', ':sending': 'sending' },
      }));
    } catch (updateError) {
      console.error('Could not save EmailJS fallback failure status', updateError.message);
    }
    return response(502, { message: 'Backend email fallback could not send the notification.' });
  }

  await database.send(new UpdateCommand({
    TableName: table,
    Key: { id },
    UpdateExpression: 'SET #fallbackStatus = :sent, #fallbackSentAt = :now REMOVE #fallbackStartedAt',
    ConditionExpression: '#fallbackStatus = :sending',
    ExpressionAttributeNames: {
      '#fallbackStatus': 'emailFallbackStatus',
      '#fallbackStartedAt': 'emailFallbackStartedAt',
      '#fallbackSentAt': 'emailFallbackSentAt',
    },
    ExpressionAttributeValues: { ':sent': 'sent', ':sending': 'sending', ':now': new Date().toISOString() },
  }));
  return response(200, { message: 'Order notification sent by the backend fallback.' });
}

exports.handler = async (event) => {
  try {
    const route = event.routeKey;
    if (route === 'POST /orders') {
      let request;
      try {
        request = parseBody(event.body);
      } catch (error) {
        return response(400, { message: error.message });
      }
      const items = request && typeof request === 'object' ? request.items : undefined;
      const products = await loadProductsByIds(items);
      let orderDetails;
      try {
        orderDetails = validateOrder(request, products);
      } catch (error) {
        return response(400, { message: error.message });
      }
      const order = { id: randomUUID(), ...orderDetails, status: 'pending', createdAt: new Date().toISOString() };
      await database.send(new PutCommand({ TableName: table, Item: order, ConditionExpression: 'attribute_not_exists(id)' }));
      return response(201, {
        id: order.id,
        items: order.items,
        totalPaise: order.totalPaise,
        message: 'Your order has been placed.',
      });
    }

    if (route === 'POST /orders/{id}/email-fallback') {
      const id = event.pathParameters?.id;
      if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return response(400, { message: 'Invalid order ID.' });
      return await emailFallbackResponse(id);
    }

    if (route === 'GET /products') {
      const products = await loadProducts();
      return response(200, {
        products: await Promise.all(products
          .filter((product) => product.status === 'active')
          .map(productForResponse)),
      });
    }

    if (route === 'GET /admin/products') {
      const products = await loadProducts();
      return response(200, { products: await Promise.all(products.map(productForResponse)) });
    }

    if (route === 'POST /admin/products') {
      let request;
      let product;
      try {
        request = parseBody(event.body);
        product = normalizeProductInput(request);
      } catch (error) {
        return response(400, { message: error.message });
      }
      const now = new Date().toISOString();
      const id = randomUUID();
      let images;
      try {
        images = await saveProductImages(id, request.images);
      } catch (error) {
        if (error instanceof ProductImageError) return response(400, { message: error.message });
        throw error;
      }
      const item = { id, catalog: 'products', ...product, images, createdAt: now, updatedAt: now };
      try {
        await database.send(new PutCommand({
          TableName: productsTable,
          Item: item,
          ConditionExpression: 'attribute_not_exists(id)',
        }));
      } catch (error) {
        await deleteRemovedProductImages(images);
        throw error;
      }
      return response(201, { product: await productForResponse(item) });
    }

    if (route === 'PATCH /admin/products/{id}') {
      const id = event.pathParameters?.id;
      if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return response(400, { message: 'Invalid product ID.' });

      let request;
      let product;
      try {
        request = parseBody(event.body);
        product = normalizeProductInput(request);
      } catch (error) {
        return response(400, { message: error.message });
      }

      const currentResult = await database.send(new GetCommand({ TableName: productsTable, Key: { id }, ConsistentRead: true }));
      const current = currentResult.Item;
      if (!current) return response(404, { message: 'Product not found.' });
      let images;
      try {
        images = await saveProductImages(id, request.images, current.images || []);
      } catch (error) {
        if (error instanceof ProductImageError) return response(400, { message: error.message });
        throw error;
      }

      let result;
      try {
        result = await database.send(new UpdateCommand({
          TableName: productsTable,
          Key: { id },
          UpdateExpression: 'SET #catalog = :catalog, #name = :name, #description = :description, #packageLabel = :packageLabel, #size = :size, #sizeUnit = :sizeUnit, #pricePaise = :pricePaise, #stock = :stock, #images = :images, #status = :status, #updatedAt = :updatedAt',
          ConditionExpression: 'attribute_exists(id)',
          ExpressionAttributeNames: {
            '#catalog': 'catalog',
            '#name': 'name',
            '#description': 'description',
            '#packageLabel': 'packageLabel',
            '#size': 'size',
            '#sizeUnit': 'sizeUnit',
            '#pricePaise': 'pricePaise',
            '#stock': 'stock',
            '#images': 'images',
            '#status': 'status',
            '#updatedAt': 'updatedAt',
          },
          ExpressionAttributeValues: {
            ':catalog': 'products',
            ':name': product.name,
            ':description': product.description,
            ':packageLabel': product.packageLabel,
            ':size': product.size,
            ':sizeUnit': product.sizeUnit,
            ':pricePaise': product.pricePaise,
            ':stock': product.stock,
            ':images': images,
            ':status': product.status,
            ':updatedAt': new Date().toISOString(),
          },
          ReturnValues: 'ALL_NEW',
        }));
      } catch (error) {
        await deleteRemovedProductImages(images, current.images || []);
        if (error.name === 'ConditionalCheckFailedException') return response(404, { message: 'Product not found.' });
        throw error;
      }
      await deleteRemovedProductImages(current.images || [], images);
      return response(200, { product: await productForResponse(result.Attributes) });
    }

    if (route === 'GET /admin/orders') {
      const status = event.queryStringParameters?.status || 'pending';
      if (!['pending', 'delivered'].includes(status)) return response(400, { message: 'Invalid status.' });
      let cursor;
      try {
        if (event.queryStringParameters?.cursor) {
          cursor = JSON.parse(Buffer.from(event.queryStringParameters.cursor, 'base64url').toString('utf8'));
          if (!cursor || typeof cursor.id !== 'string' || typeof cursor.createdAt !== 'string' || cursor.status !== status) throw new Error('Invalid cursor');
        }
      } catch {
        return response(400, { message: 'Invalid page cursor.' });
      }
      const result = await database.send(new QueryCommand({
        TableName: table, IndexName: 'StatusCreatedIndex',
        KeyConditionExpression: '#status = :status',
        ExpressionAttributeNames: { '#status': 'status' }, ExpressionAttributeValues: { ':status': status },
        ScanIndexForward: false, Limit: 50, ExclusiveStartKey: cursor,
      }));
      return response(200, { orders: result.Items || [], nextCursor: result.LastEvaluatedKey ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString('base64url') : null });
    }

    if (route === 'PATCH /admin/orders/{id}/delivered') {
      const id = event.pathParameters?.id;
      if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return response(400, { message: 'Invalid order ID.' });
      const orderResult = await database.send(new GetCommand({ TableName: table, Key: { id }, ConsistentRead: true }));
      const order = orderResult.Item;
      if (!order || order.status !== 'pending') return response(409, { message: 'Order not found or already delivered. Refresh the list.' });
      if (!Array.isArray(order.items) || order.items.length === 0 ||
          order.items.some((item) => typeof item.productId !== 'string' || !Number.isInteger(item.quantity) || item.quantity < 1)) {
        return response(409, { message: 'This order does not contain valid product quantities. Refresh the list.' });
      }
      const now = new Date().toISOString();
      try {
        await database.send(new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: table,
                Key: { id },
                UpdateExpression: 'SET #status = :delivered, deliveredAt = :now',
                ConditionExpression: 'attribute_exists(id) AND #status = :pending',
                ExpressionAttributeNames: { '#status': 'status' },
                ExpressionAttributeValues: { ':delivered': 'delivered', ':pending': 'pending', ':now': now },
              },
            },
            ...order.items.map((item) => ({
              Update: {
                TableName: productsTable,
                Key: { id: item.productId },
                UpdateExpression: 'SET #stock = #stock - :quantity',
                ConditionExpression: 'attribute_exists(id) AND attribute_exists(#stock) AND #stock >= :quantity',
                ExpressionAttributeNames: { '#stock': 'stock' },
                ExpressionAttributeValues: { ':quantity': item.quantity },
              },
            })),
          ],
        }));
        return response(200, { order: { ...order, status: 'delivered', deliveredAt: now } });
      } catch (error) {
        if (error.name === 'TransactionCanceledException' || error.name === 'ConditionalCheckFailedException') {
          return response(409, { message: 'Insufficient stock or this order was already updated. Refresh the list and check product stock.' });
        }
        throw error;
      }
    }
    return response(404, { message: 'Not found.' });
  } catch (error) {
    console.error('Store API error', error.name, error.message);
    return response(500, { message: 'Something went wrong. Please try again.' });
  }
};