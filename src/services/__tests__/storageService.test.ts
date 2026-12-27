import { describe, expect, it } from '@jest/globals';
import fs from 'fs/promises';
import path from 'path';

describe('локальное хранилище', () => {
  it('сохраняет файл туда, откуда его раздаёт сервер, и удаляет его', async () => {
    process.env.STORAGE_TYPE = 'local';
    const { saveMedia, deleteMedia } = await import('../storageService.js');

    const url = await saveMedia(Buffer.from('test'), 'voice.ogg', 'audio/ogg; codecs=opus');
    expect(url).toMatch(/^\/media\/[\w-]+\.ogg$/);

    const file = path.join(process.cwd(), 'public', url);
    expect(await fs.readFile(file, 'utf8')).toBe('test');

    await deleteMedia(url);
    await expect(fs.access(file)).rejects.toThrow();
  });
});
