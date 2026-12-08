import { tokenAddress } from "@/data/token";

/** The Elysium explorer, the same default the token bot uses for the README link. */
export const EXPLORER_ADDRESS_URL = "https://elysium.kinetiq.xyz/address/";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** The token facts the site may show: nothing at all until the address is set (and valid). */
export const tokenFacts = (address: string | null = tokenAddress): { address: string; href: string } | null =>
  address && ADDRESS.test(address) ? { address, href: EXPLORER_ADDRESS_URL + address } : null;
