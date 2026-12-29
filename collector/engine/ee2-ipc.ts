/**
 * Takes the place of EE2's `web/background/IPC.ts`, its way to the network. EE2 asks for the trade
 * site's lists of items and stats, and gets those that were built in. Nothing else is there.
 */
import { texts } from 'embedded-data';

async function proxy(url: string): Promise<Response> {
  const text = texts[`trade/${url.split('/').at(-1)}.json`];
  if (text === undefined) throw new Error('there is no network');
  return new Response(text);
}

export const Host = {
  proxy,
  onEvent: () => new AbortController(),
  sendEvent: () => {},
  isElectron: true,
};
