import type { ImgbbProvider } from '../../src/providers/imgbb.provider.js';

type UploadedImage = Awaited<ReturnType<ImgbbProvider['write']>>;

export async function withUploadedImage<T>(
  provider: Pick<ImgbbProvider, 'write' | 'delete'>,
  name: string,
  buffer: Buffer,
  use: (image: UploadedImage) => Promise<T>,
): Promise<T> {
  const image = await provider.write(name, buffer, 'image/jpeg');
  try {
    return await use(image);
  } finally {
    await provider.delete(image.key);
  }
}
