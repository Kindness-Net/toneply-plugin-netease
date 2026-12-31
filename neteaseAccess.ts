import { readProfile } from "./authorizedFile";
import { NetEaseSigner } from "./neteaseSigner";
import { qr } from "./qr";

export function createAccess() {
  const signer = new NetEaseSigner(readProfile);
  return {
    open: (path: string) => signer.open(path),
    close: (handle: string) => signer.close(handle),
    form: (handle: string, operation: string, payload: string, token: string) =>
      signer.form(handle, operation, payload, token),
    qr,
  };
}
