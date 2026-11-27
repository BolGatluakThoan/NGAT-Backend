import { Readable } from 'node:stream'
import { v2 as cloudinary } from 'cloudinary'
import { env } from './config/env.js'

export type CloudinaryDeliveryType = 'authenticated' | 'upload'

type CloudinaryImageUpload = {
  public_id: string
  format: string
  secure_url: string
}

function configuredCloudinary() {
  const cloudName = env.CLOUDINARY_CLOUD_NAME?.trim()
  const apiKey = env.CLOUDINARY_API_KEY?.trim()
  const apiSecret = env.CLOUDINARY_API_SECRET?.trim()

  if (!cloudName || !apiKey || !apiSecret
    || [cloudName, apiKey, apiSecret].some((value) => /^your_/i.test(value))) {
    throw new Error('Cloudinary storage is not configured. Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET.')
  }

  cloudinary.config({
    cloud_name: cloudName,
    api_key: apiKey,
    api_secret: apiSecret,
    secure: true,
  })

  return cloudinary
}

export function uploadCloudinaryImage(
  image: Buffer,
  publicId: string,
  deliveryType: CloudinaryDeliveryType,
): Promise<CloudinaryImageUpload> {
  const client = configuredCloudinary()

  return new Promise((resolve, reject) => {
    const uploadStream = client.uploader.upload_stream({
      public_id: publicId,
      resource_type: 'image',
      type: deliveryType,
      overwrite: false,
      unique_filename: false,
    }, (error, result) => {
      if (error) {
        reject(error)
        return
      }
      if (!result) {
        reject(new Error('Cloudinary returned no image upload result.'))
        return
      }
      resolve({
        public_id: result.public_id,
        format: result.format,
        secure_url: result.secure_url,
      })
    })

    Readable.from([image]).pipe(uploadStream)
  })
}

async function fetchCloudinaryImage(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) })
  if (!response.ok) {
    throw new Error(`Cloudinary image delivery failed with HTTP ${response.status}.`)
  }

  const contentType = response.headers.get('content-type')
  if (!contentType?.toLowerCase().startsWith('image/')) {
    throw new Error('Cloudinary returned a non-image response for an image asset.')
  }

  return {
    contentType,
    image: Buffer.from(await response.arrayBuffer()),
  }
}

export async function downloadAuthenticatedImage(publicId: string, format: string) {
  const client = configuredCloudinary()
  const url = client.url(publicId, {
    resource_type: 'image',
    type: 'authenticated',
    format,
    secure: true,
    sign_url: true,
  })

  return fetchCloudinaryImage(url)
}

export async function downloadPrivateImage(publicId: string, format: string) {
  const client = configuredCloudinary()
  const url = client.utils.private_download_url(publicId, format, {
    resource_type: 'image',
    type: 'authenticated',
    expires_at: Math.floor(Date.now() / 1000) + 60,
  })

  return fetchCloudinaryImage(url)
}

export async function deleteCloudinaryImage(publicId: string, deliveryType: CloudinaryDeliveryType) {
  const client = configuredCloudinary()
  await client.uploader.destroy(publicId, {
    resource_type: 'image',
    type: deliveryType,
    invalidate: true,
  })
}
