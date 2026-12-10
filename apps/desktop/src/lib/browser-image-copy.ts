import { translateNow } from '@/i18n'
import { getRuntimeI18nLocale } from '@/i18n/runtime'
import { fetchBrowserImage } from '@/lib/browser-image-download'
import { notifyError } from '@/store/notifications'

function browserImageCopyError(
  key: 'noDimensions' | 'noCanvas' | 'encodeFailed' | 'decodeFailed' | 'secureContext' | 'fetchFailed',
  status?: number
): string {
  const locale = getRuntimeI18nLocale()

  if (locale === 'zh') {
    switch (key) {
      case 'noDimensions':
        return '图片尺寸无效，无法复制'
      case 'noCanvas':
        return 'Canvas 2D 渲染上下文不可用'
      case 'encodeFailed':
        return '无法将图片编码为 PNG'
      case 'decodeFailed':
        return '无法解码图片以复制到剪贴板'
      case 'secureContext':
        return '将图片复制到剪贴板需要安全上下文（HTTPS）'
      case 'fetchFailed':
        return `获取图片失败（${status ?? ''}）`
    }
  }

  if (locale === 'zh-hant') {
    switch (key) {
      case 'noDimensions':
        return '圖片尺寸無效，無法複製'
      case 'noCanvas':
        return 'Canvas 2D 繪圖環境不可用'
      case 'encodeFailed':
        return '無法將圖片編碼為 PNG'
      case 'decodeFailed':
        return '無法解碼圖片以複製到剪貼簿'
      case 'secureContext':
        return '將圖片複製到剪貼簿需要安全連線（HTTPS）'
      case 'fetchFailed':
        return `擷取圖片失敗（${status ?? ''}）`
    }
  }

  switch (key) {
    case 'noDimensions':
      return 'Image has no dimensions to copy'
    case 'noCanvas':
      return 'Canvas 2D context is unavailable'
    case 'encodeFailed':
      return 'Failed to encode image as PNG'
    case 'decodeFailed':
      return 'Failed to decode image for clipboard copy'
    case 'secureContext':
      return 'Copying images to the clipboard requires a secure context (HTTPS)'
    case 'fetchFailed':
      return `Image fetch failed (${status ?? ''})`
  }
}

function blobToPng(blob: Blob): Promise<Blob> {
  const objectUrl = URL.createObjectURL(blob)

  return new Promise((resolve, reject) => {
    const image = new Image()

    image.onload = () => {
      URL.revokeObjectURL(objectUrl)

      try {
        const isSvg = blob.type === 'image/svg+xml'
        const width = image.naturalWidth || image.width || (isSvg ? 800 : 0)
        const height = image.naturalHeight || image.height || (isSvg ? 600 : 0)

        if (!width || !height) {
          reject(new Error(browserImageCopyError('noDimensions')))

          return
        }

        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height

        const context = canvas.getContext('2d')

        if (!context) {
          reject(new Error(browserImageCopyError('noCanvas')))

          return
        }

        context.drawImage(image, 0, 0, width, height)
        canvas.toBlob(png => {
          if (png) {
            resolve(png)
          } else {
            reject(new Error(browserImageCopyError('encodeFailed')))
          }
        }, 'image/png')
      } catch (error) {
        reject(error)
      }
    }

    image.onerror = () => {
      URL.revokeObjectURL(objectUrl)
      reject(new Error(browserImageCopyError('decodeFailed')))
    }

    image.src = objectUrl
  })
}

async function fetchImageAsPngBlob(url: string): Promise<Blob> {
  const target = new URL(url, window.location.href)
  let blob: Blob

  if (target.origin !== window.location.origin && !['blob:', 'data:'].includes(target.protocol)) {
    blob = await fetchBrowserImage(target)
  } else {
    const response = await fetch(target.href)

    if (!response.ok) {
      throw new Error(browserImageCopyError('fetchFailed', response.status))
    }

    blob = await response.blob()
  }

  return blob.type === 'image/png' ? blob : blobToPng(blob)
}

/** Copy an image URL into the system clipboard as PNG in browser-hosted mode. */
export async function copyImageFromUrl(url: string): Promise<boolean> {
  if (!url) {
    return false
  }

  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
    notifyError(new Error(browserImageCopyError('secureContext')), translateNow('common.copyFailed'))

    return false
  }

  try {
    // Pass the async fetch/conversion as a Promise inside ClipboardItem so
    // navigator.clipboard.write runs synchronously inside the click gesture
    // (required by Safari/WebKit user-activation checks).
    const pngBlobPromise = fetchImageAsPngBlob(url)

    // Observe rejections independently in case navigator.clipboard.write rejects
    // before consuming the ClipboardItem promise.
    void pngBlobPromise.catch(() => undefined)

    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlobPromise })])

    return true
  } catch (error) {
    notifyError(error, translateNow('common.copyFailed'))

    return false
  }
}
