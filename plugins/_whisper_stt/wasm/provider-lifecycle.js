export function reconcileSpeechProvider({
  enabled,
  supported,
  runtimeReady,
  registered,
  register,
  cancel,
  unregister,
}) {
  const shouldRegister = enabled === true && supported === true && runtimeReady === true;
  if (shouldRegister && !registered) register();
  if (!shouldRegister && registered) {
    cancel();
    unregister();
  }
  return shouldRegister;
}
