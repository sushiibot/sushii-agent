const DISCORD_CDN_HOSTS = new Set([
  "cdn.discordapp.com", "media.discordapp.net", "images-ext-1.discordapp.net", "images-ext-2.discordapp.net",
]);

export function isDiscordCdnUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && DISCORD_CDN_HOSTS.has(url.host);
  } catch {
    return false;
  }
}

const VISION_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp"]);

export function isVisionImageType(contentType: string): boolean {
  return VISION_IMAGE_TYPES.has(contentType.split(";")[0].trim().toLowerCase());
}

export function isImageUrl(url: string): boolean {
  return /\.(png|jpe?g|gif|webp)$/i.test(url.split(/[?#]/, 1)[0]);
}

export function isPdf(name: string, contentType?: string | null): boolean {
  return /\.pdf$/i.test(name) || contentType?.split(";")[0].trim().toLowerCase() === "application/pdf";
}
