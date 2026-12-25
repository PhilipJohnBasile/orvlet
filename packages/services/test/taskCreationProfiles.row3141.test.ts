// Disposable review proof. Public activation owner and admission, inert app factory; no agent/model execution.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { admitTaskCreation } from '../src/orvlet-agent/taskCreationAdmission.ts';
import { setDataBaseDir } from '../src/paths.ts';
import { activateSessionForResume, listSessions } from '../../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/server-operations.ts';
import { acceptTaskCreation } from '../../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/task-creation-receipt.ts';
import { writeSessionPermissionProfile } from '../../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/session-permission-profile.ts';
import { writeSessionAgentProfile } from '../../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/session-agent-profile.ts';
import { resolveTemporarySessionStorageRoot } from '../../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/temporary-sessions.ts';
import { orvletSessionCreateParamsSchema, orvletSessionStateSnapshotSchema, resolveWorkspaceKey, ORVLET_PROTOCOL_NAME, ORVLET_PROTOCOL_VERSION } from '../../shared/src/index.ts';
import test from 'node:test';
import { tmpdir } from 'node:os';

for (const scenario of ['permission','agent','mismatch','custom','legacy']) test(`creation recovery preserves required profile snapshots: ${scenario}`, async () => {
const root=await mkdtemp(join(tmpdir(),'orvlet-profile-recovery-')); setDataBaseDir(root);
try {
const env = { HOME: root, ORVLET_STORAGE_DIR: join(root, 'cli-storage') };
const cliStorage = resolveTemporarySessionStorageRoot(env);
const params: any = { workspacePath: root, workspaceIdentity: 'remote:ssh:synthetic:22:fixture:' + root, remoteSessionId: 'attachment-a', creationOperationId: 'profile-proof-op', modelSelection: { providerId: 'fixture', modelId: 'model', options: { reasoningLevel: 'default' } }, mode: 'build', permissionProfile: scenario === 'legacy' ? undefined : {id:'read-only'}, agentProfile: scenario === 'legacy' ? undefined : scenario === 'custom' ? 'custom:Fixture' : 'reviewer', toolAllowlist: ['Read'] };
const workspace = { workspacePath: root, workspaceIdentity: params.workspaceIdentity, workspaceKey: resolveWorkspaceKey(params), remoteSessionId: params.remoteSessionId };
let session: any; let accepted: any; let latestOptions: any; let creates = 0; let resumes = 0;
const store = { getSession: async () => session, listSessions: async () => session ? [session] : [], messages: async () => [], sessionEntries: async ({type}: any) => type === 'host/task-creation/v1' && accepted ? [accepted] : [], saveSessionEntry: async (entry: any) => { accepted = entry; } };
const context = { sessions: new Map(), appRuntimePreferences: {}, deps: { env, cwd: root, sessionStore: store, createSessionEventStore: () => ({}), workspaceHookPolicyProvider: {}, createOrvletApp: async (options: any) => {
  latestOptions = options;
  // Inert app object captures effective isolation/config; no runtime, tool, provider or hook starts.
  return { sessionId: session.id, runtime: { subscribeEvents: () => () => {} }, resume: async () => { resumes++; return { modelSelection: params.modelSelection }; } };
} }, requestClient: async () => ({ memoryEnabled: false, nativeSearchEnhancementsEnabled: false, askUserQuestionAutoResolutionEnabled: false }), v4Interactions: { initializeAskUserQuestionAutoResolutionEnabled: async () => {} } };
function snap(trace: string) { return orvletSessionStateSnapshotSchema.parse({ protocol:{name:ORVLET_PROTOCOL_NAME,version:ORVLET_PROTOCOL_VERSION}, session:{sessionId:'profile-session',traceId:trace,workspace,sessionKind:'interactive',title:'Fixture',mode:'build',status:'idle',createdAt:1,updatedAt:1}, settings:{model:{available:[],current:params.modelSelection},mode:{current:'build'},thoughtLevel:{available:[],enabled:false}}, projection:{sessionId:'profile-session',status:'idle',mode:'build',turnCount:0,totalTokenCount:0,contextUsed:0,contextWindow:200000,pendingPermissions:[],activeToolCalls:[],backgroundJobs:[]},runtime:{eventSeq:0,stateRevision:0,pendingRequestIds:[]},messages:[] }); }
const agent = {
  listSessions: async (input: any) => (await listSessions(context as never, { workspace, traceId:input.traceId, creationOperation:input.creationOperation, includeArchived:true, limit:2 })).sessions,
  resumeSession: async (input: any) => {
    const { record } = await activateSessionForResume(context as never, {sessionId:input.sessionId,workspace,toolAllowlist:input.toolAllowlist});
    assert.equal(record.workspace.remoteSessionId, params.remoteSessionId);
    assert.deepEqual(latestOptions.runtimeConfig.toolAllowlist,['Read']);
    return snap(session.traceID); // Snapshot mapping does not expose either profile; no expected profile check in admission.
  }
};
const permission = {id:'read-only',name:'Read only',policy:{mode:'read-only',network:'off',autoApprove:false}};
const profile: any = {version:1,id:params.agentProfile ?? 'reviewer',name:'Reviewer',instructions:'Synthetic',toolDisallowlist:['Write'],readOnly:true,planOnStart:false};
const create = async (trace: string, operation: any) => {
  creates++;
  session={id:'profile-session',traceID:trace,directory:root,path:root,workspaceID:params.workspaceIdentity,time:{created:1,updated:1},title:'Fixture',taskType:'interactive'};
  await writeSessionPermissionProfile(cliStorage,session.id,permission as never);
  await writeSessionAgentProfile(cliStorage,session.id,profile);
  const createParams=orvletSessionCreateParamsSchema.parse({workspace,creationOperation:operation,model:params.modelSelection,mode:params.mode,thoughtLevel:'default',agentProfile:params.agentProfile,permissionProfile:params.permissionProfile});
  await acceptTaskCreation(store as never,{ensureSessionPersistedForExternalActivity:async()=>{}},session.id,trace,createParams);
  return snap(trace);
};
await admitTaskCreation(params,agent,create);
await admitTaskCreation({...params,reconcileCreationOnly:true},agent,create);
assert.equal(latestOptions.runtimeConfig.permissionProfile.id,'read-only');
assert.equal(latestOptions.mainAgentProfile.id, params.agentProfile ?? 'reviewer');
assert.equal(latestOptions.mainAgentProfile.readOnly,true);
context.sessions.clear();
if (scenario === 'permission') await rm(join(cliStorage,'session-permission-profiles',session.id+'.json'));
if (scenario === 'agent') await rm(join(cliStorage,'session-agent-profiles',session.id+'.json'));
if (scenario === 'mismatch') await writeSessionAgentProfile(cliStorage,session.id,{...profile,id:'planner'});
if (scenario === 'legacy') {
  await rm(join(cliStorage,'session-permission-profiles',session.id+'.json'));
  await rm(join(cliStorage,'session-agent-profiles',session.id+'.json'));
}
if (scenario === 'custom') { profile.instructions='Changed source'; profile.readOnly=false; }
if (['permission','agent','mismatch'].includes(scenario)) {
  await assert.rejects(admitTaskCreation({...params,reconcileCreationOnly:true},agent,create), /required.*profile/i);
  assert.equal(resumes,1,'missing snapshots must refuse before app activation');
} else {
  await admitTaskCreation({...params,reconcileCreationOnly:true},agent,create);
  if (scenario === 'custom') {
    assert.equal(latestOptions.mainAgentProfile.id,'custom:Fixture');
    assert.equal(latestOptions.mainAgentProfile.instructions,'Synthetic');
    assert.equal(latestOptions.mainAgentProfile.readOnly,true);
    assert.deepEqual(latestOptions.mainAgentProfile.toolDisallowlist,['Write']);
  }
}
assert.equal(creates,1,'uncertainty never authorizes a replacement task');

} finally { setDataBaseDir(null); await rm(root,{recursive:true,force:true}); }
});
