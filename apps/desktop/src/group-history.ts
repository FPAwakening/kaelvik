/** Only completed, public group messages (never task evidence or model internals). */
export interface GroupHistoryRequest {
  query: string;
  group?: string;
  cursor?: { group: string; before: number };
}

export interface GroupHistoryLocation {
  group: string;
  topic: string;
  message: string;
}

export interface GroupHistoryHit extends GroupHistoryLocation {
  groupTitle: string;
  topicTitle: string;
  sender: string;
  at: number;
  snippet: string;
}

export interface GroupHistoryPage {
  hits: GroupHistoryHit[];
  next?: NonNullable<GroupHistoryRequest["cursor"]>;
}

export interface GroupHistoryContext {
  location: GroupHistoryLocation;
  groupTitle: string;
  topicTitle: string;
  messages: { id: string; sender: string; at: number; text: string; truncated: boolean }[];
}

export interface GroupHeader {
  id: string;
  title: string;
  updated: number;
  archived: boolean;
}
