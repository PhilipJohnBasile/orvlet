// Frozen once released: this SQL text is the checksum input of migration
// "0026_encrypted_storage_guards_v2" (specs/encrypted-storage.md, "Formats", "Posture and guards").
//
// Sealed values moved to format 2 (`orvenc2:`, bound to table, column and row). The guards of
// 0025 accepted only `orvenc1:`; this replaces every one of them with the same trigger for the new
// prefix. A plaintext value that looks like an envelope is stored escaped (`orvraw:`), so it never
// passes a guard as ciphertext.
export const ENCRYPTED_STORAGE_GUARDS_V2_MIGRATION_SQL = `
drop trigger if exists message_data_sealed_insert;
drop trigger if exists message_data_sealed_update;
drop trigger if exists part_data_sealed_insert;
drop trigger if exists part_data_sealed_update;
drop trigger if exists session_entry_data_sealed_insert;
drop trigger if exists session_entry_data_sealed_update;
drop trigger if exists input_history_text_sealed_insert;
drop trigger if exists input_history_text_sealed_update;
drop trigger if exists input_history_attachments_sealed_insert;
drop trigger if exists input_history_attachments_sealed_update;
drop trigger if exists session_input_payload_sealed_insert;
drop trigger if exists session_input_payload_sealed_update;
drop trigger if exists todo_content_sealed_insert;
drop trigger if exists todo_content_sealed_update;
drop trigger if exists session_title_sealed_insert;
drop trigger if exists session_title_sealed_update;

create trigger if not exists message_data_sealed_insert before insert on message
when new.data not like 'orvenc2:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists message_data_sealed_update before update of data on message
when new.data not like 'orvenc2:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists part_data_sealed_insert before insert on part
when new.data not like 'orvenc2:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists part_data_sealed_update before update of data on part
when new.data not like 'orvenc2:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists session_entry_data_sealed_insert before insert on session_entry
when new.data not like 'orvenc2:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists session_entry_data_sealed_update before update of data on session_entry
when new.data not like 'orvenc2:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists input_history_text_sealed_insert before insert on input_history
when new.text not like 'orvenc2:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists input_history_text_sealed_update before update of text on input_history
when new.text not like 'orvenc2:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists input_history_attachments_sealed_insert before insert on input_history
when new.attachments is not null and new.attachments not like 'orvenc2:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists input_history_attachments_sealed_update before update of attachments on input_history
when new.attachments is not null and new.attachments not like 'orvenc2:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists session_input_payload_sealed_insert before insert on session_input
when new.payload not like 'orvenc2:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists session_input_payload_sealed_update before update of payload on session_input
when new.payload not like 'orvenc2:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists todo_content_sealed_insert before insert on todo
when new.content not like 'orvenc2:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists todo_content_sealed_update before update of content on todo
when new.content not like 'orvenc2:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'mode' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists session_title_sealed_insert before insert on session
when new.title <> '' and new.title not like 'orvenc2:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'titles' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;

create trigger if not exists session_title_sealed_update before update of title on session
when new.title <> '' and new.title not like 'orvenc2:%' and exists (select 1 from local_setting where scope = 'storage' and scope_id = 'global' and namespace = 'encryption' and key = 'titles' and value = 'encrypted')
begin
  select raise(abort, 'orvlet_encrypted_storage_requires_sealed_content');
end;
`;
