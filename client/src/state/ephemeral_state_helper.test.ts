import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./scenario_store', () => ({
  useScenarioStore: {
    subscribe: vi.fn(),
  },
}));

import {
  DEFERRED_SYNC,
  EphemeralStateHelper,
  IMMEDIATE_SYNC,
  USER_SYNC,
  beginDeferredUserWrites,
  commitDeferredUserWrites,
  discardDeferredUserWrites,
  ephemeralStateSlice,
  isEntityInDeferredSync,
  isEntityLockedForEditing,
  useDeferredSyncStore,
  type IEphemeralStateDelegate,
} from './ephemeral_state_helper';
import { useScenarioStore } from './scenario_store';

type TestEntity = {
  id: string;
  value: string;
};

function createHelper() {
  const store = new Map<string, TestEntity>();
  const db = new Map<string, TestEntity>();
  const delegate: IEphemeralStateDelegate<TestEntity> = {
    setStoreState: vi.fn((entities) => {
      for (const entity of entities) {
        store.set(entity.id, entity);
      }
    }),
    deleteStoreState: vi.fn((entities) => {
      for (const entity of entities) {
        store.delete(entity.id);
      }
    }),
    setDatabaseState: vi.fn(async (entities) => {
      for (const entity of entities) {
        db.set(entity.id, entity);
      }
    }),
    deleteDatabaseState: vi.fn(async (entities) => {
      for (const entity of entities) {
        db.delete(entity.id);
      }
    }),
    getEntitiesFromDatabase: vi.fn(async (entities: TestEntity[]) => {
      return entities
        .map((entity) => db.get(entity.id))
        .filter((entity): entity is TestEntity => Boolean(entity));
    }),
  };

  return {
    db,
    delegate,
    helper: new EphemeralStateHelper(delegate),
    store,
  };
}

describe('EphemeralStateHelper', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useDeferredSyncStore.setState({
      isDeferringUserWrites: false,
      syncingEntityIds: {},
    });
  });

  it('applies and persists immediate updates', async () => {
    const { delegate, helper, store } = createHelper();
    const entity = { id: 'one', value: 'updated' };

    helper.stageUpdatedEntity(entity, IMMEDIATE_SYNC);

    expect(store.get(entity.id)).toEqual(entity);
    expect(delegate.setDatabaseState).toHaveBeenCalledOnce();
    expect(delegate.setDatabaseState).toHaveBeenCalledWith([entity]);
  });

  it('makes deferred updates visible before committing them', async () => {
    const { delegate, helper, store } = createHelper();
    const entity = { id: 'one', value: 'updated' };

    helper.stageUpdatedEntity(entity, DEFERRED_SYNC);

    expect(store.get(entity.id)).toEqual(entity);
    expect(delegate.setDatabaseState).not.toHaveBeenCalled();

    await helper.commitChanges();

    expect(delegate.setDatabaseState).toHaveBeenCalledWith([entity]);
  });

  it('commits only the latest deferred operation for each entity', async () => {
    const { delegate, helper } = createHelper();
    const first = { id: 'one', value: 'first' };
    const second = { id: 'one', value: 'second' };

    helper.stageUpdatedEntity(first, DEFERRED_SYNC);
    helper.stageUpdatedEntity(second, DEFERRED_SYNC);
    helper.stageDeletedEntity(second, DEFERRED_SYNC);
    await helper.commitChanges();

    expect(delegate.setDatabaseState).not.toHaveBeenCalled();
    expect(delegate.deleteDatabaseState).toHaveBeenCalledWith([second]);
  });

  it('rejects an immediate conflict before mutating store state', async () => {
    const { delegate, helper, store } = createHelper();
    const deferred = { id: 'one', value: 'deferred' };
    const immediate = { id: 'one', value: 'immediate' };

    helper.stageUpdatedEntity(deferred, DEFERRED_SYNC);

    expect(() => helper.stageUpdatedEntity(immediate, IMMEDIATE_SYNC)).toThrow(
      'Cannot immediately sync entity. Deferred sync is pending.'
    );
    expect(store.get(deferred.id)).toEqual(deferred);
    expect(delegate.setStoreState).toHaveBeenCalledOnce();
  });

  it('passes batches to each delegate once', async () => {
    const { delegate, helper } = createHelper();
    const entities = [
      { id: 'one', value: 'first' },
      { id: 'two', value: 'second' },
    ];

    helper.stageUpdatedEntities(entities, DEFERRED_SYNC);
    await helper.commitChanges();

    expect(delegate.setStoreState).toHaveBeenCalledOnce();
    expect(delegate.setStoreState).toHaveBeenCalledWith(entities);
    expect(delegate.setDatabaseState).toHaveBeenCalledOnce();
    expect(delegate.setDatabaseState).toHaveBeenCalledWith(entities);
  });

  it('refreshes affected entities when pending changes are discarded, restoring persisted and deleting non-persisted', async () => {
    const { db, delegate, helper, store } = createHelper();
    const persisted = { id: 'persisted', value: 'original' };
    db.set(persisted.id, persisted);
    store.set(persisted.id, persisted);

    const updatedPersisted = { id: 'persisted', value: 'updated' };
    const newlyCreated = { id: 'new-uncommitted', value: 'draft' };

    helper.stageUpdatedEntities([updatedPersisted, newlyCreated], DEFERRED_SYNC);
    expect(store.get(persisted.id)).toEqual(updatedPersisted);
    expect(store.get(newlyCreated.id)).toEqual(newlyCreated);

    await helper.discardPendingChanges();

    expect(delegate.getEntitiesFromDatabase).toHaveBeenCalledWith([updatedPersisted, newlyCreated]);
    expect(delegate.deleteStoreState).toHaveBeenCalledWith([newlyCreated]);
    expect(delegate.setStoreState).toHaveBeenLastCalledWith([persisted]);
    expect(store.get(persisted.id)).toEqual(persisted);
    expect(store.has(newlyCreated.id)).toBe(false);

    await helper.commitChanges();
    expect(delegate.setDatabaseState).not.toHaveBeenCalled();
  });

  it('abandons pending changes without persistence or refresh', async () => {
    const { delegate, helper } = createHelper();

    helper.stageUpdatedEntity({ id: 'one', value: 'updated' }, DEFERRED_SYNC);
    helper.abandonPendingChanges();
    await helper.commitChanges();

    expect(delegate.setDatabaseState).not.toHaveBeenCalled();
    expect(delegate.getEntitiesFromDatabase).not.toHaveBeenCalled();
  });

  it('abandons pending changes when its configured scenario subscription observes a new ID', async () => {
    const { delegate } = createHelper();
    const slice = ephemeralStateSlice(delegate, {
      discardPendingChangesOnScenarioChange: true,
    });

    slice.ephemeralStateHelper.stageUpdatedEntity({ id: 'one', value: 'updated' }, DEFERRED_SYNC);

    const subscribe = vi.mocked(useScenarioStore.subscribe);
    const listener = subscribe.mock.calls[0]?.[0];
    expect(listener).toBeDefined();

    (listener as (state: any, previousState: any) => void)(
      { activeScenario: { id: 'new' } },
      { activeScenario: { id: 'old' } }
    );
    await slice.commitAllChanges();

    expect(delegate.setDatabaseState).not.toHaveBeenCalled();
    expect(delegate.getEntitiesFromDatabase).not.toHaveBeenCalled();
  });

  it('tracks deferred sync entities in useDeferredSyncStore and releases them on commit', async () => {
    const { helper } = createHelper();
    const entity = { id: 'track-1', value: 'v1' };

    expect(isEntityInDeferredSync(entity.id)).toBe(false);

    helper.stageUpdatedEntity(entity, DEFERRED_SYNC);
    expect(isEntityInDeferredSync(entity.id)).toBe(true);

    await helper.commitChanges();
    expect(isEntityInDeferredSync(entity.id)).toBe(false);
  });

  it('releases deferred sync entities on discard or abandon', async () => {
    const { helper } = createHelper();
    const entity = { id: 'track-2', value: 'v1' };

    helper.stageUpdatedEntity(entity, DEFERRED_SYNC);
    expect(isEntityInDeferredSync(entity.id)).toBe(true);
    await helper.discardPendingChanges();
    expect(isEntityInDeferredSync(entity.id)).toBe(false);

    helper.stageUpdatedEntity(entity, DEFERRED_SYNC);
    expect(isEntityInDeferredSync(entity.id)).toBe(true);
    helper.abandonPendingChanges();
    expect(isEntityInDeferredSync(entity.id)).toBe(false);
  });

  it('supports upfront locking via lockEntitiesForDeferredSync and releases on commit', async () => {
    const { helper } = createHelper();
    const entity = { id: 'upfront-1', value: 'initial' };

    expect(isEntityInDeferredSync(entity.id)).toBe(false);

    helper.lockEntitiesForDeferredSync([entity]);
    expect(isEntityInDeferredSync(entity.id)).toBe(true);

    expect(() => helper.stageUpdatedEntity({ id: entity.id, value: 'immediate' }, IMMEDIATE_SYNC)).toThrow(
      'Cannot immediately sync entity. Deferred sync is pending.'
    );

    await helper.commitChanges();
    expect(isEntityInDeferredSync(entity.id)).toBe(false);
  });

  it('upgrades a locked operation when staged and does not clobber existing operations', async () => {
    const { helper, delegate } = createHelper();
    const entity = { id: 'lock-upgrade-1', value: 'initial' };

    helper.lockEntitiesForDeferredSync([entity]);
    expect(isEntityInDeferredSync(entity.id)).toBe(true);

    // Staging deferred upsert upgrades the lock
    helper.stageUpdatedEntity({ id: entity.id, value: 'new-val' }, DEFERRED_SYNC);
    expect(isEntityInDeferredSync(entity.id)).toBe(true);

    // Calling lock again should not clobber the staged upsert
    helper.lockEntitiesForDeferredSync([entity]);

    await helper.commitChanges();
    expect(delegate.setDatabaseState).toHaveBeenCalledWith([{ id: entity.id, value: 'new-val' }]);
    expect(isEntityInDeferredSync(entity.id)).toBe(false);
  });

  it('discarding upfront locks without mutations releases sync status without database refresh', async () => {
    const { helper, delegate } = createHelper();
    const entity = { id: 'lock-discard-1', value: 'initial' };

    helper.lockEntitiesForDeferredSync([entity]);
    expect(isEntityInDeferredSync(entity.id)).toBe(true);

    await helper.discardPendingChanges();
    expect(delegate.getEntitiesFromDatabase).not.toHaveBeenCalled();
    expect(isEntityInDeferredSync(entity.id)).toBe(false);
  });

  it('auto-defers USER_SYNC writes across helpers during beginDeferredUserWrites and commits or discards them cleanly', async () => {
    const { helper: helper1, store: store1, delegate: delegate1 } = createHelper();
    const { helper: helper2, store: store2, delegate: delegate2 } = createHelper();
    const primary = { id: 'auto-1', value: 'orig-1' };
    const secondary = { id: 'auto-2', value: 'orig-2' };

    helper1.stageUpdatedEntity(primary, IMMEDIATE_SYNC);
    helper2.stageUpdatedEntity(secondary, IMMEDIATE_SYNC);
    vi.clearAllMocks();

    // When not deferring user writes, USER_SYNC still writes immediately.
    helper2.stageUpdatedEntity({ id: secondary.id, value: 'immediate-ok' }, USER_SYNC);
    expect(delegate2.setDatabaseState).toHaveBeenCalledTimes(1);

    // beginDeferredUserWrites enables transaction mode without populating syncingEntityIds.
    beginDeferredUserWrites();
    expect(useDeferredSyncStore.getState().isDeferringUserWrites).toBe(true);
    expect(useDeferredSyncStore.getState().syncingEntityIds).toEqual({});

    vi.clearAllMocks();
    helper1.stageUpdatedEntity({ id: primary.id, value: 'edited-1' }, USER_SYNC);
    helper2.stageUpdatedEntity({ id: secondary.id, value: 'edited-2' }, USER_SYNC);
    expect(delegate1.setDatabaseState).not.toHaveBeenCalled();
    expect(delegate2.setDatabaseState).not.toHaveBeenCalled();
    expect(useDeferredSyncStore.getState().syncingEntityIds).toEqual({
      [primary.id]: true,
      [secondary.id]: true,
    });

    // Discarding rolls back both stores and clears isDeferringUserWrites and syncingEntityIds.
    await discardDeferredUserWrites();
    expect(store1.get(primary.id)?.value).toBe('orig-1');
    expect(store2.get(secondary.id)?.value).toBe('immediate-ok');
    expect(useDeferredSyncStore.getState().isDeferringUserWrites).toBe(false);
    expect(useDeferredSyncStore.getState().syncingEntityIds).toEqual({});

    // Committing flushes both stores and clears isDeferringUserWrites and syncingEntityIds.
    beginDeferredUserWrites();
    helper1.stageUpdatedEntity({ id: primary.id, value: 'committed-1' }, USER_SYNC);
    helper2.stageUpdatedEntity({ id: secondary.id, value: 'committed-2' }, USER_SYNC);
    await commitDeferredUserWrites();
    expect(delegate1.setDatabaseState).toHaveBeenCalledWith([{ id: primary.id, value: 'committed-1' }]);
    expect(delegate2.setDatabaseState).toHaveBeenCalledWith([{ id: secondary.id, value: 'committed-2' }]);
    expect(useDeferredSyncStore.getState().isDeferringUserWrites).toBe(false);
    expect(useDeferredSyncStore.getState().syncingEntityIds).toEqual({});
  });

  it('treats syncing entities as unlocked for editing while deferring user writes and locked otherwise', async () => {
    const { helper } = createHelper();
    const userEdited = { id: 'edit-lock-1', value: 'v1' };
    const lockedEntity = { id: 'edit-lock-2', value: 'v2' };

    beginDeferredUserWrites();
    helper.stageUpdatedEntity(userEdited, USER_SYNC);
    expect(isEntityInDeferredSync(userEdited.id)).toBe(true);
    expect(isEntityLockedForEditing(userEdited.id)).toBe(false);
    await discardDeferredUserWrites();

    helper.lockEntitiesForDeferredSync([lockedEntity]);
    expect(isEntityInDeferredSync(lockedEntity.id)).toBe(true);
    expect(isEntityLockedForEditing(lockedEntity.id)).toBe(true);
    await helper.discardPendingChanges();
  });

  it('enforces mutual exclusion between upfront deferred-sync locking and beginDeferredUserWrites', async () => {
    const { helper } = createHelper();
    const entity = { id: 'exclusive-1', value: 'v1' };

    helper.lockEntitiesForDeferredSync([entity]);
    expect(() => beginDeferredUserWrites()).toThrow(
      'Cannot begin deferred user writes while deferred sync is already pending.'
    );
    await helper.discardPendingChanges();

    beginDeferredUserWrites();
    expect(() => helper.lockEntitiesForDeferredSync([entity])).toThrow(
      'Cannot lock entities for deferred sync while user writes are being deferred.'
    );
    await discardDeferredUserWrites();
  });

  it('proceeds immediately for system writes on an unlocked entity while deferring user writes, and throws on pending ones', async () => {
    const { db, delegate, helper, store } = createHelper();
    const pendingEntity = { id: 'pending-user-1', value: 'orig' };
    const unlockedEntity = { id: 'unlocked-1', value: 'immediate-val' };

    beginDeferredUserWrites();
    helper.stageUpdatedEntity(pendingEntity, USER_SYNC);

    helper.stageUpdatedEntity(unlockedEntity, IMMEDIATE_SYNC);
    expect(store.get(unlockedEntity.id)).toEqual(unlockedEntity);
    expect(delegate.setDatabaseState).toHaveBeenCalledOnce();
    expect(delegate.setDatabaseState).toHaveBeenCalledWith([unlockedEntity]);
    expect(db.get(unlockedEntity.id)).toEqual(unlockedEntity);

    expect(() =>
      helper.stageUpdatedEntity({ id: pendingEntity.id, value: 'system-fail' }, IMMEDIATE_SYNC)
    ).toThrow('Cannot immediately sync entity. Deferred sync is pending.');

    await discardDeferredUserWrites();
  });

  it('resolves immediate writes without waiting for slow database persistence while still draining before discard refresh', async () => {
    const db = new Map<string, TestEntity>();
    const store = new Map<string, TestEntity>();
    const firstWriteGate = Promise.withResolvers<void>();

    const delegate: IEphemeralStateDelegate<TestEntity> = {
      setStoreState: vi.fn((entities) => {
        for (const entity of entities) {
          store.set(entity.id, entity);
        }
      }),
      deleteStoreState: vi.fn((entities) => {
        for (const entity of entities) {
          store.delete(entity.id);
        }
      }),
      setDatabaseState: vi.fn(async (entities) => {
        await firstWriteGate.promise;
        for (const entity of entities) {
          db.set(entity.id, entity);
        }
      }),
      deleteDatabaseState: vi.fn(async () => {}),
      getEntitiesFromDatabase: vi.fn(async (entities: TestEntity[]) =>
        entities.map((e) => db.get(e.id)).filter((e): e is TestEntity => Boolean(e))
      ),
    };

    const helper = new EphemeralStateHelper(delegate);
    const moved = { id: 'char-1', value: 'moved' };

    // Immediate write resolves immediately even though setDatabaseState is still pending
    helper.stageUpdatedEntity(moved, IMMEDIATE_SYNC);
    expect(store.get(moved.id)).toEqual(moved);
    expect(db.get(moved.id)).toBeUndefined();

    // User opens Object Editor, edits, then discards before the background DB write finishes
    beginDeferredUserWrites();
    helper.stageUpdatedEntity({ id: moved.id, value: 'draft-to-discard' }, USER_SYNC);

    let discardDone = false;
    const discardPromise = discardDeferredUserWrites().then(() => {
      discardDone = true;
    });

    await Promise.resolve();
    expect(discardDone).toBe(false);
    expect(delegate.getEntitiesFromDatabase).not.toHaveBeenCalled();

    // Once the in-flight background write settles, discard refreshes the persisted 'moved' state
    firstWriteGate.resolve();
    await discardPromise;

    expect(discardDone).toBe(true);
    expect(store.get(moved.id)).toEqual(moved);
  });
});
