export function createComposerDelivery({ updateChatInput, sendMessage } = {}) {
  if (typeof updateChatInput !== "function" || typeof sendMessage !== "function") {
    throw new TypeError("Composer delivery requires draft and send callbacks.");
  }
  return Object.freeze({
    insertDraft(transcript) {
      return updateChatInput(String(transcript ?? ""));
    },
    sendLiteral(transcript) {
      return sendMessage({
        message: String(transcript ?? ""),
        skipExtensions: true,
      });
    },
  });
}
