// specs/recoverable-deletes.md: what the delete dialogs say, and the Secure wipe setting.
const recoverableDeleteMessages: Record<string, string> = {
  "confirmDialog.taskDeleteDescriptionTrash":
    "The chat is saved as a file in the Trash first, so you can get it back: import that .orvlet-task.json file from Settings → Data & storage. Then it is removed from Orvlet. While it moves, the chat takes no input.",
  "confirmDialog.archivedTaskDeleteDescriptionTrash":
    "The task is saved as a file in the Trash first, so you can get it back, and then it is removed from the task list and the archive.",
  "taskList.bulkDeleteDescriptionTrash":
    "Each task is saved as a file in the Trash first, so you can get it back, and then it is removed from Orvlet. A task the Trash does not take is left as it is.",
  "settings.dataStorage.secureWipeTitle": "Deleting chats",
  "settings.dataStorage.secureWipeLabel": "Secure wipe on delete",
  "settings.dataStorage.secureWipeDescription":
    "Off: deleting a chat saves it as a file in the Trash first, so you can get it back. On: no Trash copy; the chat's history is wiped from Orvlet's storage and cannot be recovered.",
};
export default recoverableDeleteMessages;
