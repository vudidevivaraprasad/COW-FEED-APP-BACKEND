const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeProductInput } = require('../src/product-validation');

const product = () => ({
  name: 'Cow Feed',
  description: 'Everyday nutrition.',
  packageLabel: 'bag',
  size: 25,
  sizeUnit: 'kg',
  price: 1250,
});

test('normalizes product fields and stores rupee prices as paise', () => {
  const result = normalizeProductInput({ ...product(), name: ' Cow Feed ' });
  assert.equal(result.name, 'Cow Feed');
  assert.equal(result.pricePaise, 125000);
  assert.equal(result.status, 'active');
});

test('rejects invalid size, price precision, and status', () => {
  for (const changes of [{ size: 0 }, { price: 1.999 }, { price: 0.001 }, { status: 'deleted' }]) {
    assert.throws(() => normalizeProductInput({ ...product(), ...changes }));
  }
});
