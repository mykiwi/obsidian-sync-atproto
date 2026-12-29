/**
 * The address of the sign-in pages, for all the tools.
 */

/**
 * The folder of the web that holds the sign-in pages of the releases.
 *
 * It is here and not in `mise.toml`: Obsidian builds the plugin again without
 * mise, and must get the file that was published.
 */
const DEFAULT_SITE_URL = "https://obsidian.mk.software";

/**
 * The folder of the web that holds the sign-in pages.
 *
 * With an empty OAUTH_SITE_URL there is none, and the user pastes the address
 * of the last page by hand.
 */
export const SITE_URL = process.env.OAUTH_SITE_URL ?? DEFAULT_SITE_URL;
