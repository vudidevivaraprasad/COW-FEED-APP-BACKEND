function normalizeProductInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Please provide product details.');
  }

  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const description = typeof input.description === 'string' ? input.description.trim() : '';
  const packageLabel = typeof input.packageLabel === 'string' ? input.packageLabel.trim() : '';
  const sizeUnit = typeof input.sizeUnit === 'string' ? input.sizeUnit.trim() : '';
  const size = Number(input.size);
  const price = Number(input.price);
  const stock = input.stock === undefined ? 0 : Number(input.stock);
  const status = input.status === undefined ? 'active' : input.status;

  if (!name || name.length > 100) throw new Error('Product name must be 1 to 100 characters.');
  if (description.length > 500) throw new Error('Product description must be no more than 500 characters.');
  if (!packageLabel || packageLabel.length > 30) throw new Error('Package label must be 1 to 30 characters.');
  if (!sizeUnit || sizeUnit.length > 20) throw new Error('Size unit must be 1 to 20 characters.');
  if (!Number.isFinite(size) || size <= 0 || size > 1_000_000) throw new Error('Product size must be a positive number.');
  if (!Number.isFinite(price) || price <= 0 || price > 10_000_000) throw new Error('Product price must be greater than zero.');
  if (!Number.isSafeInteger(stock) || stock < 0 || stock > 1_000_000_000) throw new Error('Stock must be a whole number between 0 and 1,000,000,000.');

  const pricePaise = Math.round((price + Number.EPSILON) * 100);
  if (pricePaise < 1) throw new Error('Product price must be at least one paisa.');
  if (Math.abs(price - pricePaise / 100) > 1e-8) throw new Error('Product price can have at most two decimal places.');
  if (!['active', 'inactive'].includes(status)) throw new Error('Product status is invalid.');

  return { name, description, packageLabel, size, sizeUnit, pricePaise, stock, status };
}

module.exports = { normalizeProductInput };
