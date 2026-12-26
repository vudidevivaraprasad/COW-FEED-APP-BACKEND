const test = require('node:test');
const assert = require('node:assert/strict');
const { validateOrder } = require('../src/order-validation');

const products = [
  { id: 'cow-feed', name: 'Cow Feed', size: 25, sizeUnit: 'kg', packageLabel: 'bag', pricePaise: 125000, stock: 10, status: 'active' },
  { id: 'calcu-liquid', name: 'Calcu Liquid', size: 1, sizeUnit: 'L', packageLabel: 'bottle', pricePaise: 25000, stock: 10, status: 'active' },
];
const order = () => ({
  customer: { name: ' Sita ', village: 'Palem', mandal: 'Nellore', mobile: '9876543210' },
  items: [{ productId: 'cow-feed', quantity: 2 }, { productId: 'calcu-liquid', quantity: 1 }],
});

test('normalizes customer details and snapshots trusted product information and prices', () => {
  const result = validateOrder(order(), products);
  assert.equal(result.customer.name, 'Sita');
  assert.equal(result.items[0].name, 'Cow Feed');
  assert.equal(result.items[0].size, 25);
  assert.equal(result.items[0].unitPricePaise, 125000);
  assert.equal(result.items[0].lineTotalPaise, 250000);
  assert.equal(result.items[1].quantity, 1);
  assert.equal(result.totalPaise, 275000);
});

test('rejects invalid customer details, products and quantities', () => {
  for (const mutate of [
    (value) => { value.customer.mobile = '123'; },
    (value) => { value.customer.village = ' '; },
    (value) => { value.items = []; },
    (value) => { value.items[0].productId = 'unknown'; },
    (value) => { value.items[0].quantity = 0; },
    (value) => { value.items.push(value.items[0]); },
  ]) {
    const value = order();
    mutate(value);
    assert.throws(() => validateOrder(value, products));
  }
});

test('rejects products that have been deactivated', () => {
  const value = order();
  assert.throws(() => validateOrder(value, products.map((product) => ({ ...product, status: 'inactive' }))));
});

test('rejects quantities greater than available stock', () => {
  const value = order();
  value.items[0].quantity = 11;
  assert.throws(() => validateOrder(value, products), /not have enough stock/);
});