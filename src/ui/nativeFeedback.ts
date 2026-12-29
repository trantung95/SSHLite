/** Build the consistent title used by the native port-forward prompts. */
export function portForwardStepTitle(step: 1 | 2 | 3 | 4, total: 3 | 4 = 4): string {
  return `Create Port Forward — Step ${step} of ${total}`;
}

/** Validate a Transmission Control Protocol port entered in a native input box. */
export function validatePort(
  value: string,
  unavailablePorts: ReadonlySet<number> = new Set()
): string | null {
  if (!value.trim()) {
    return 'Enter a port';
  }

  if (!/^[0-9]+$/.test(value)) {
    return 'Port must be between 1 and 65535';
  }

  const port = Number(value);
  if (port < 1 || port > 65535) {
    return 'Port must be between 1 and 65535';
  }

  if (unavailablePorts.has(port)) {
    return `Local port ${port} is already forwarded`;
  }

  return null;
}

/** Format an error so the action, reason, and recovery stay visible together. */
export function formatErrorMessage(action: string, reason: string, recovery: string): string {
  const punctuate = (text: string): string => /[.!?]$/.test(text) ? text : `${text}.`;
  return `${action} failed: ${punctuate(reason)} ${punctuate(recovery)}`;
}
