/** Imported first: EE2 logs parts of the item, and stdout is for the answer alone. */
for (const method of ['debug', 'error', 'info', 'log', 'trace', 'warn'] as const) {
  console[method] = () => {};
}
