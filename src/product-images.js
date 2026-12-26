const { randomUUID } = require('node:crypto');
const { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand, S3Client } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const s3 = new S3Client({});
const bucket = process.env.PRODUCT_IMAGES_BUCKET;
const MAX_PRODUCT_IMAGES = 2;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const imageTypes = {
  'image/jpeg': { extension: 'jpg', matches: (data) => data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff },
  'image/png': { extension: 'png', matches: (data) => data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) },
  'image/webp': { extension: 'webp', matches: (data) => data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP' },
};

class ProductImageError extends Error {}

function decodeImage(image) {
  if (!image || typeof image !== 'object' || typeof image.data !== 'string' ||
      typeof image.contentType !== 'string' || !imageTypes[image.contentType]) {
    throw new ProductImageError('Product images must be JPEG, PNG, or WebP files.');
  }
  const encoded = image.data.replace(/\s/g, '');
  if (!encoded || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) ||
      Buffer.from(encoded, 'base64').toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) {
    throw new ProductImageError('A product image is not valid base64 data.');
  }
  const body = Buffer.from(encoded, 'base64');
  if (body.length > MAX_IMAGE_BYTES) throw new ProductImageError('Each product image must be no larger than 2 MB.');
  if (!imageTypes[image.contentType].matches(body)) throw new ProductImageError('Product image content does not match its file type.');
  return { body, contentType: image.contentType, extension: imageTypes[image.contentType].extension };
}

async function deleteProductImages(keys) {
  if (!keys.length) return;
  if (!bucket) throw new Error('Product image storage is not configured.');
  await s3.send(new DeleteObjectsCommand({
    Bucket: bucket,
    Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
  }));
}

async function saveProductImages(productId, submitted, existing = []) {
  if (submitted === undefined) return existing;
  if (!Array.isArray(submitted) || submitted.length > MAX_PRODUCT_IMAGES) {
    throw new ProductImageError('A product can have up to two images.');
  }
  if (!bucket && submitted.some((image) => image && image.data)) {
    throw new Error('Product image storage is not configured.');
  }

  const existingById = new Map((existing || []).map((image) => [image.id, image]));
  const retainedIds = new Set();
  const retained = [];
  const uploads = [];
  for (const image of submitted) {
    if (image && typeof image.id === 'string') {
      const current = existingById.get(image.id);
      if (!current || retainedIds.has(image.id)) throw new ProductImageError('A selected product image is invalid.');
      retainedIds.add(image.id);
      retained.push(current);
    } else {
      const decoded = decodeImage(image);
      const id = randomUUID();
      uploads.push({ id, key: `products/${productId}/${id}.${decoded.extension}`, ...decoded });
    }
  }

  if (uploads.length) {
    try {
      await Promise.all(uploads.map((image) => s3.send(new PutObjectCommand({
        Bucket: bucket,
        Key: image.key,
        Body: image.body,
        ContentType: image.contentType,
        CacheControl: 'public, max-age=3600',
      }))));
    } catch (error) {
      const uploadedKeys = uploads.map((image) => image.key);
      try {
        await deleteProductImages(uploadedKeys);
      } catch (cleanupError) {
        console.error('Could not clean up incomplete product image upload', cleanupError.message);
      }
      throw error;
    }
  }
  return [...retained, ...uploads.map(({ id, key }) => ({ id, key }))];
}

async function productImagesForResponse(images = []) {
  if (images.length && !bucket) throw new Error('Product image storage is not configured.');
  return Promise.all(images.map(async ({ id, key }) => ({
    id,
    url: await getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: 12 * 60 * 60 }),
  })));
}

async function deleteRemovedProductImages(previous = [], next = []) {
  const retained = new Set(next.map((image) => image.key));
  const removed = previous.filter((image) => !retained.has(image.key)).map((image) => image.key);
  if (!removed.length) return;
  try {
    await deleteProductImages(removed);
  } catch (error) {
    console.error('Could not remove replaced product images', error.message);
  }
}

module.exports = {
  MAX_IMAGE_BYTES,
  MAX_PRODUCT_IMAGES,
  ProductImageError,
  decodeImage,
  deleteRemovedProductImages,
  productImagesForResponse,
  saveProductImages,
};
