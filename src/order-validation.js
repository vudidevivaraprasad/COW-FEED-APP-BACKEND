function validateOrder(input, products) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Please provide order details.');
  }

  const customer = {};
  for (const field of ['name', 'village', 'mandal', 'mobile']) {
    if (typeof input.customer?.[field] !== 'string') {
      throw new Error(`Please provide a valid ${field}.`);
    }
    customer[field] = input.customer[field].trim();
    if (!customer[field] || customer[field].length > 100) {
      throw new Error(`Please provide a valid ${field}.`);
    }
  }
  if (!/^[6-9]\d{9}$/.test(customer.mobile)) {
    throw new Error('Please enter a valid 10-digit Indian mobile number.');
  }
  if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > 50) {
    throw new Error('Please select at least one product.');
  }
  const activeProducts = new Map((products || [])
    .filter((product) => product.status === 'active')
    .map((product) => [product.id, product]));
  const seen = new Set();
  const items = input.items.map((item) => {
    const product = item && activeProducts.get(item.productId);
    if (!item || !product || seen.has(item.productId) ||
        !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 999) {
      throw new Error('Please provide valid product quantities.');
    }
    if (!Number.isSafeInteger(product.stock) || product.stock < item.quantity) {
      throw new Error(`${product.name} does not have enough stock for that quantity. Please refresh the catalog.`);
    }
    seen.add(item.productId);
    const lineTotalPaise = product.pricePaise * item.quantity;
    return {
      productId: product.id,
      name: product.name,
      size: product.size,
      sizeUnit: product.sizeUnit,
      packageLabel: product.packageLabel,
      quantity: item.quantity,
      unitPricePaise: product.pricePaise,
      lineTotalPaise,
    };
  });
  return { customer, items, totalPaise: items.reduce((total, item) => total + item.lineTotalPaise, 0) };
}

module.exports = { validateOrder };