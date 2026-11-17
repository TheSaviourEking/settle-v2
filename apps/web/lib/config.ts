/** The host shown in every link people share. Never derived from the browser's location. */
export const PUBLIC_LINK_HOST = "settleme.cash";

/** `settleme.cash/ada` or `settleme.cash/ada/<slug>`, as displayed. */
export const linkText = (username: string, slug?: string): string =>
  slug ? `${PUBLIC_LINK_HOST}/${username}/${slug}` : `${PUBLIC_LINK_HOST}/${username}`;

/** The same link as a URL, for copy and share. */
export const linkUrl = (username: string, slug?: string): string => `https://${linkText(username, slug)}`;
