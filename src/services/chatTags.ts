/** Метки чата хранятся в Chat.tags как JSON-массив строк. */
export const chatTags = (raw: string | null | undefined): string[] => {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
};

/** Условие Prisma «у чата есть такая метка»: ищем строку вместе с кавычками, чтобы «оплата» не совпала с «предоплата». */
export const hasTag = (tag: string) => ({ contains: JSON.stringify(tag) });
