import { createRequire } from 'node:module';

// Only load a native credential backend for explicit, remembered connections.
function entry(reference: string) {
  const { Entry }: typeof import('@napi-rs/keyring') = createRequire(import.meta.url)(
    '@napi-rs/keyring',
  );
  return new Entry('Chordwork', reference, { linux: { store: 'secret-service' } });
}
export const systemCredentials = {
  get: (ref: string) => entry(ref).getPassword(),
  set: (ref: string, value: string) => entry(ref).setPassword(value),
  remove: (ref: string) => entry(ref).deleteCredential(),
};
