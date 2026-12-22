import { CHAT_IMAGE_EDGE, CHAT_MAX_IMAGE_BYTES } from '@meeting/contracts';

export async function prepareChatImage(file: File): Promise<string> {
  if (!/^image\/(jpeg|png|webp|gif|avif)$/.test(file.type) || file.size > 12 * 1024 * 1024) {
    throw new Error('Unsupported image');
  }
  // Rasterization removes metadata and limits both upload and displayed size.
  const url = URL.createObjectURL(file);
  const image = new Image();
  try {
    image.src = url;
    await image.decode();
    const { naturalWidth: w, naturalHeight: h } = image;
    if (!w || !h || w * h > 48_000_000) throw new Error('Invalid image size');
    const canvas = document.createElement('canvas');
    let scale = Math.min(1, CHAT_IMAGE_EDGE / Math.max(w, h));
    for (const quality of [.86, .78, .72, .65]) {
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) break;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (blob && blob.type === 'image/jpeg' && blob.size <= CHAT_MAX_IMAGE_BYTES) {
        return await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(',')[1]);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        });
      }
      scale *= .75;
    }
    throw new Error('Image too large');
  } finally { URL.revokeObjectURL(url); }
}
