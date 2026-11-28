// Campaigns and Settings › Messages share one way to write the client's name. Campaigns used {first_name} at first, and
// saved ones still have it, so both spellings are filled in.
export const FIRST_NAME = "{{first_name}}";
export const fillFirstName = (text: string, name: string) => text.replace(/\{\{\s*first_name\s*\}\}|\{first_name\}/g, () => name);
