import React, { useMemo, useState } from 'react';
import {
  BUILTIN_ROLES,
  canManageTargetRole,
  DirectoryEntry,
  getRoleRank,
  isDeveloperRole,
  PERMISSION_CATEGORIES,
  PERMISSION_META,
  PermissionCategory,
  PERMISSIONS,
  RoleDefinition,
} from '../types';

interface RolesViewProps {
  me: DirectoryEntry;
  canManageRoles: boolean;
  myRolePermissions: number[];
  roles: RoleDefinition[];
  branches: string[];
  locations: string[];
  onCreateRole: (params: {
    name: string;
    branchScope: string;
    locationScope: string;
    permissions: number[];
  }) => Promise<void>;
  onUpdateRole: (params: {
    role: RoleDefinition;
    newName: string;
    branchScope: string;
    locationScope: string;
    permissions: number[];
    summary: string;
  }) => Promise<void>;
  onToast: (m: string) => void;
}

const scopeText = (sb: string, sl: string) =>
  `${sb === 'All' ? 'All branches' : sb} / ${sl === 'All' ? 'all locations' : sl}`;

export const RolesView: React.FC<RolesViewProps> = ({
  me,
  canManageRoles,
  myRolePermissions,
  roles,
  branches,
  locations,
  onCreateRole,
  onUpdateRole,
  onToast,
}) => {
  const [roleName, setRoleName] = useState('');
  const [branchScope, setBranchScope] = useState('All');
  const [locScope, setLocScope] = useState('All');
  const [checkedPerms, setCheckedPerms] = useState<number[]>([]);
  const [createErr, setCreateErr] = useState('');
  const [busy, setBusy] = useState(false);

  // Edit modal
  const [editing, setEditing] = useState<RoleDefinition | null>(null);
  const [editName, setEditName] = useState('');
  const [editSb, setEditSb] = useState('All');
  const [editSl, setEditSl] = useState('All');
  const [editPerms, setEditPerms] = useState<number[]>([]);
  const [editErr, setEditErr] = useState('');

  const isDev = isDeveloperRole(me.role);
  const canCreateCustom = canManageRoles && (isDev || getRoleRank(me.role) > 20);

  const canGrantPermission = (permIdx: number) =>
    isDev || (permIdx !== 6 && myRolePermissions.includes(permIdx));

  const togglePerm = (list: number[], idx: number) => {
    if (!canGrantPermission(idx)) return list;
    return list.includes(idx) ? list.filter((x) => x !== idx) : [...list, idx].sort((a, b) => a - b);
  };

  const grantableIndices = useMemo(
    () => PERMISSION_META.map((m) => m.index).filter((idx) => canGrantPermission(idx)),
    [isDev, myRolePermissions]
  );

  const groupedMeta = useMemo(() => {
    const map = new Map<PermissionCategory, typeof PERMISSION_META>();
    for (const cat of PERMISSION_CATEGORIES) {
      map.set(
        cat,
        PERMISSION_META.filter((m) => m.category === cat)
      );
    }
    return map;
  }, []);

  const handleCreate = async () => {
    setCreateErr('');
    const clean = roleName.trim();
    if (!clean) return;
    if (roles.some((r) => r.name.toLowerCase() === clean.toLowerCase())) {
      setCreateErr('A role with that name already exists.');
      return;
    }
    if (!canManageTargetRole(me.role, clean)) {
      setCreateErr('You can only create roles strictly lower than your own role.');
      return;
    }
    setBusy(true);
    try {
      await onCreateRole({
        name: clean,
        branchScope,
        locationScope: locScope,
        permissions: checkedPerms.filter(canGrantPermission),
      });
      setRoleName('');
      setCheckedPerms([]);
      onToast(`Role "${clean}" created`);
    } catch (err: unknown) {
      setCreateErr(err instanceof Error ? err.message : 'Unable to create role.');
    } finally {
      setBusy(false);
    }
  };

  const openEdit = (r: RoleDefinition) => {
    if (!canManageRoles || !canManageTargetRole(me.role, r.name)) return;
    setEditing(r);
    setEditName(r.name);
    setEditSb(r.branchScope);
    setEditSl(r.locationScope);
    setEditPerms(
      Array.from(
        new Set(
          (r.permissions || []).filter(
            (p) => Number.isInteger(p) && p >= 0 && p < PERMISSIONS.length
          )
        )
      ).sort((a, b) => a - b)
    );
    setEditErr('');
  };

  const handleSaveEdit = async () => {
    if (!editing) return;
    if (!canManageTargetRole(me.role, editing.name)) {
      return setEditErr('You cannot edit your own role or any upper role.');
    }
    const isLocked = (BUILTIN_ROLES as readonly string[]).includes(editing.name);
    const nextName = isLocked ? editing.name : editName.trim();
    if (!nextName) return setEditErr('Role name is required.');
    if (!canManageTargetRole(me.role, nextName)) {
      return setEditErr('Role name conflicts with your role or an upper role.');
    }
    if (
      !isLocked &&
      roles.some((x) => x.roleId !== editing.roleId && x.name.toLowerCase() === nextName.toLowerCase())
    ) {
      return setEditErr('A role with that name already exists.');
    }

    const sanitizedPerms = isDev ? editPerms : editPerms.filter(canGrantPermission);

    const changes: string[] = [];
    if (nextName !== editing.name) changes.push(`renamed from "${editing.name}"`);
    if (editSb !== editing.branchScope || editSl !== editing.locationScope) {
      changes.push(
        `scope ${scopeText(editing.branchScope, editing.locationScope)} to ${scopeText(editSb, editSl)}`
      );
    }
    const added = sanitizedPerms
      .filter((k) => !editing.permissions.includes(k))
      .map((k) => PERMISSIONS[k]);
    const removed = editing.permissions
      .filter((k) => !sanitizedPerms.includes(k))
      .map((k) => PERMISSIONS[k]);
    if (added.length) changes.push(`added ${added.join(', ')}`);
    if (removed.length) changes.push(`removed ${removed.join(', ')}`);

    if (!changes.length) {
      setEditing(null);
      onToast('No changes');
      return;
    }

    setBusy(true);
    setEditErr('');
    try {
      await onUpdateRole({
        role: editing,
        newName: nextName,
        branchScope: editSb,
        locationScope: editSl,
        permissions: sanitizedPerms,
        summary: changes.join('; '),
      });
      setEditing(null);
      onToast('Role updated');
    } catch (err: unknown) {
      const raw = err instanceof Error ? err.message : 'Unable to update role.';
      try {
        const parsed = JSON.parse(raw) as { error?: string };
        setEditErr(parsed.error || raw);
      } catch {
        setEditErr(raw);
      }
    } finally {
      setBusy(false);
    }
  };

  const visibleRoles = useMemo(
    () =>
      roles
        .filter((r) => r.name !== 'Developer')
        .sort((a, b) => getRoleRank(b.name) - getRoleRank(a.name)),
    [roles]
  );

  const renderPermissionGroups = (
    selected: number[],
    onChange: React.Dispatch<React.SetStateAction<number[]>>
  ) => (
    <div className="role-perm-sections">
      {PERMISSION_CATEGORIES.map((cat) => {
        const items = groupedMeta.get(cat) || [];
        return (
          <div key={cat} className="role-perm-group">
            <div className="role-perm-group-hd">{cat}</div>
            <div className="role-perm-grid">
              {items.map((m) => {
                const allowed = canGrantPermission(m.index);
                const checked = selected.includes(m.index);
                return (
                  <label
                    key={m.index}
                    className={`role-perm-opt${checked ? ' on' : ''}${!allowed ? ' disabled' : ''}`}
                  >
                    <input
                      type="checkbox"
                      disabled={!allowed}
                      checked={checked}
                      onChange={() => onChange((cur) => togglePerm(cur, m.index))}
                    />
                    <span className="role-perm-copy">
                      <b>{m.label}</b>
                      <small>{m.description}</small>
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );

  return (
    <div className="view on" id="v-roles">
      <div className="glass sec" style={{ marginTop: 0 }}>
        <div className="role-head-bar">
          <div>
            <h3>Roles and access</h3>
            <div className="sub">
              Access controls across every operational page, module, and administrative action ({PERMISSIONS.length} permissions).
            </div>
          </div>
          <span className="role-count-pill">
            {visibleRoles.length} configurable role{visibleRoles.length === 1 ? '' : 's'}
          </span>
        </div>

        <div className="tbl roles-dtbl">
          <table id="rt">
            <thead>
              <tr>
                <th>Role</th>
                <th>Scope</th>
                <th>Access</th>
                {PERMISSION_META.map((m) => (
                  <th
                    key={m.index}
                    className="role-perm-th"
                    title={`${m.category}: ${m.label} — ${m.description}`}
                  >
                    {m.shortLabel}
                  </th>
                ))}
                {canManageRoles && <th />}
              </tr>
            </thead>
            <tbody>
              {visibleRoles.map((r) => {
                const canEditThisRole = canManageRoles && canManageTargetRole(me.role, r.name);
                const activeCount = PERMISSION_META.filter((m) =>
                  r.permissions.includes(m.index)
                ).length;
                return (
                  <tr key={r.roleId}>
                    <td>
                      <b>{r.name}</b>
                    </td>
                    <td>{scopeText(r.branchScope, r.locationScope)}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <span className="role-access-cnt">
                        {activeCount}/{PERMISSIONS.length}
                      </span>
                    </td>
                    {PERMISSION_META.map((m) => (
                      <td
                        key={m.index}
                        className="ok role-perm-td"
                        title={`${m.label}: ${r.permissions.includes(m.index) ? 'Allowed' : 'Restricted'}`}
                      >
                        {r.permissions.includes(m.index) ? '✓' : '—'}
                      </td>
                    ))}
                    {canManageRoles && (
                      <td style={{ whiteSpace: 'nowrap' }}>
                        {canEditThisRole ? (
                          <button className="btn g" type="button" onClick={() => openEdit(r)}>
                            Edit
                          </button>
                        ) : (
                          <span className="sub">
                            {r.name === me.role ? 'Your role' : 'Protected'}
                          </span>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="m-only role-cards">
          {visibleRoles.map((r) => {
            const canEditThisRole = canManageRoles && canManageTargetRole(me.role, r.name);
            const activePermNames = PERMISSION_META.filter((m) =>
              r.permissions.includes(m.index)
            ).map((m) => m.label);
            return (
              <div key={r.roleId} className="role-m-card">
                <div className="role-m-hd">
                  <div>
                    <b>{r.name}</b>
                    <div className="sub">
                      {scopeText(r.branchScope, r.locationScope)} · {activePermNames.length}/{PERMISSIONS.length} options
                    </div>
                  </div>
                  {canManageRoles &&
                    (canEditThisRole ? (
                      <button className="btn g" type="button" onClick={() => openEdit(r)}>
                        Edit
                      </button>
                    ) : (
                      <span className="sub">
                        {r.name === me.role ? 'Your role' : 'Protected'}
                      </span>
                    ))}
                </div>
                <div className="role-m-perms">
                  {activePermNames.length ? (
                    activePermNames.join(' · ')
                  ) : (
                    <span className="sub">Core workspace view access only</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div className="sub" style={{ marginTop: 12 }}>
          Developer always has full, unrestricted access to every screen and action (including Activity Log).
          Dashboard, Tasks, Attendance, KPI &amp; scores, and My profile are available to all signed-in staff,
          while optional modules and privileged actions are governed by the role toggles above.
        </div>
      </div>

      {canCreateCustom && (
        <div className="glass sec" id="rf">
          <div className="role-head-bar">
            <div>
              <h3>Create a custom role</h3>
              <div className="sub">
                Assign branch/location scope and choose which app modules and actions this role can access.
              </div>
            </div>
            <div className="role-quick-acts">
              <button
                type="button"
                className="btn g"
                onClick={() => setCheckedPerms([...grantableIndices])}
              >
                Select all
              </button>
              <button type="button" className="btn g" onClick={() => setCheckedPerms([])}>
                Clear
              </button>
            </div>
          </div>

          <div className="row">
            <div>
              <label htmlFor="rn">Role name</label>
              <input
                id="rn"
                placeholder="e.g. Plant Supervisor"
                value={roleName}
                onChange={(e) => setRoleName(e.target.value)}
              />
            </div>
            <div>
              <label htmlFor="rsb">Branch scope</label>
              <select
                id="rsb"
                value={branchScope}
                onChange={(e) => setBranchScope(e.target.value)}
              >
                <option value="All">All</option>
                {branches.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="rsl">Location scope</label>
              <select
                id="rsl"
                value={locScope}
                onChange={(e) => setLocScope(e.target.value)}
              >
                <option value="All">All</option>
                {locations.map((l) => (
                  <option key={l} value={l}>
                    {l}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <label style={{ marginTop: 14, display: 'block' }}>
            App options &amp; permissions ({checkedPerms.length} selected)
          </label>
          {renderPermissionGroups(checkedPerms, setCheckedPerms)}

          {createErr && <div className="er">{createErr}</div>}

          <div style={{ marginTop: 16 }}>
            <button
              className="btn"
              id="rcb"
              type="button"
              disabled={busy}
              onClick={handleCreate}
            >
              Create role
            </button>
          </div>
        </div>
      )}

      {editing && (
        <div
          className="ov"
          onClick={(e) => e.target === e.currentTarget && setEditing(null)}
        >
          <div className="md role-edit-md">
            <div className="role-head-bar" style={{ marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>Edit role · {editing.name}</h3>
              <div className="role-quick-acts">
                <button
                  type="button"
                  className="btn g"
                  onClick={() =>
                    setEditPerms((cur) => {
                      const next = new Set(cur);
                      grantableIndices.forEach((idx) => next.add(idx));
                      return Array.from(next).sort((a, b) => a - b);
                    })
                  }
                >
                  Select all
                </button>
                <button
                  type="button"
                  className="btn g"
                  onClick={() =>
                    setEditPerms((cur) => cur.filter((idx) => !canGrantPermission(idx)))
                  }
                >
                  Clear
                </button>
              </div>
            </div>

            <label>Role name</label>
            <input
              value={editName}
              disabled={(BUILTIN_ROLES as readonly string[]).includes(editing.name)}
              onChange={(e) => setEditName(e.target.value)}
            />
            {(BUILTIN_ROLES as readonly string[]).includes(editing.name) && (
              <div className="sub" style={{ marginTop: 6 }}>
                Built-in role names are fixed because the app&apos;s access rules depend on
                them. Scope and permissions can be changed.
              </div>
            )}

            <div className="row" style={{ marginTop: 10 }}>
              <div>
                <label>Branch scope</label>
                <select value={editSb} onChange={(e) => setEditSb(e.target.value)}>
                  {Array.from(new Set(['All', ...branches, editing.branchScope])).map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label>Location scope</label>
                <select value={editSl} onChange={(e) => setEditSl(e.target.value)}>
                  {Array.from(new Set(['All', ...locations, editing.locationScope])).map((l) => (
                    <option key={l} value={l}>
                      {l}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <label style={{ marginTop: 12, display: 'block' }}>
              App options &amp; permissions ({editPerms.length}/{PERMISSIONS.length} enabled)
            </label>
            {renderPermissionGroups(editPerms, setEditPerms)}

            {editErr && <div className="er">{editErr}</div>}

            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 18 }}>
              <button className="btn g" type="button" onClick={() => setEditing(null)}>
                Cancel
              </button>
              <button className="btn" type="button" disabled={busy} onClick={handleSaveEdit}>
                Save changes
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
