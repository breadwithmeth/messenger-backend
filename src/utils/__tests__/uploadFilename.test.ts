import { describe, expect, it } from '@jest/globals';
import { decodeUploadFilename } from '../uploadFilename.js';

describe('decodeUploadFilename', () => {
  it('возвращает русское имя, прочитанное как latin1', () => {
    const name = 'Доверенность № 75.pdf';
    expect(decodeUploadFilename(Buffer.from(name, 'utf8').toString('latin1'))).toBe(name);
  });

  it('не меняет обычные и уже правильные имена', () => {
    for (const name of ['report.pdf', 'Договор.pdf', 'caf\u00e9.png']) {
      expect(decodeUploadFilename(name)).toBe(name);
    }
  });
});
