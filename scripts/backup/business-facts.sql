-- One line per object in the business schemas: kind, tab, name, tab, fingerprint.
-- Run on production inside the backup's snapshot and again on the restored copy; the two must match.
-- Every backup file carries these fingerprints. Changing the text of one makes older files fail their check.
-- psql variables: schemas, a comma-separated list; platform_roles, a pattern for Supabase's own roles.
-- s: the schemas whose tables are saved. every_s: also warehouse_load, whose tables are not saved but whose
-- permissions, default grants, functions and types are.
with every_s as (select oid, nspname from pg_namespace where nspname = any(string_to_array(:'schemas', ',') || 'warehouse_load'::text))
, s as (select * from every_s where nspname = any(string_to_array(:'schemas', ',')))
, acl as (
  select c.oid, string_agg(x.line, ' ' order by x.line) v from pg_class c join s on s.oid = c.relnamespace,
    lateral (select coalesce(g.rolname, 'PUBLIC') || ':' || a.privilege_type || ':' || a.is_grantable line
             from aclexplode(coalesce(c.relacl, acldefault(case c.relkind when 'S' then 's'::"char" else 'r'::"char" end, c.relowner))) a left join pg_roles g on g.oid = a.grantee) x group by 1)
, facts(kind, name, v) as (
  select 'relation', c.oid::regclass::text, c.relkind::text || ' rls=' || c.relrowsecurity || ' force=' || c.relforcerowsecurity
         || ' options=' || coalesce(c.reloptions::text, '') || ' grants=' || coalesce(acl.v, '')
    from pg_class c join s on s.oid = c.relnamespace left join acl on acl.oid = c.oid where c.relkind in ('r', 'p', 'v', 'm', 'S')
  union all
  select 'column', c.oid::regclass || '.' || a.attname, format_type(a.atttypid, a.atttypmod) || ' notnull=' || a.attnotnull
         || ' identity=' || a.attidentity::text || ' generated=' || a.attgenerated::text || ' default=' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
         || ' grants=' || coalesce(a.attacl::text, '')
    from pg_attribute a join pg_class c on c.oid = a.attrelid join s on s.oid = c.relnamespace
    left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
    where a.attnum > 0 and not a.attisdropped and c.relkind in ('r', 'p', 'v', 'm')
  union all
  select 'view', c.oid::regclass::text, pg_get_viewdef(c.oid) from pg_class c join s on s.oid = c.relnamespace where c.relkind in ('v', 'm')
  union all
  select 'index', i.indexrelid::regclass::text, pg_get_indexdef(i.indexrelid) || ' valid=' || i.indisvalid
    from pg_index i join pg_class c on c.oid = i.indrelid join s on s.oid = c.relnamespace where c.relkind in ('r', 'p', 'm')
  union all
  select 'constraint', k.conrelid::regclass || '.' || k.conname, pg_get_constraintdef(k.oid) || ' validated=' || k.convalidated
    from pg_constraint k join s on s.oid = k.connamespace where k.conrelid <> 0
  union all
  select 'trigger', t.tgrelid::regclass || '.' || t.tgname, pg_get_triggerdef(t.oid) || ' enabled=' || t.tgenabled::text
    from pg_trigger t join pg_class c on c.oid = t.tgrelid join s on s.oid = c.relnamespace where not t.tgisinternal
  union all
  select 'policy', p.polrelid::regclass || '.' || p.polname, p.polcmd::text || p.polpermissive || ' '
         || coalesce((select string_agg(coalesce(r.rolname, 'PUBLIC'), ',' order by r.rolname) from unnest(p.polroles) o left join pg_roles r on r.oid = o), '')
         || ' using=' || coalesce(pg_get_expr(p.polqual, p.polrelid), '') || ' check=' || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '')
    from pg_policy p join pg_class c on c.oid = p.polrelid join s on s.oid = c.relnamespace
  union all
  select 'function', f.oid::regprocedure::text, pg_get_functiondef(f.oid) || ' grants=' || coalesce(
         (select string_agg(coalesce(g.rolname, 'PUBLIC') || ':' || a.privilege_type || case when a.is_grantable then ':may pass on' else '' end, ' ' order by g.rolname, a.privilege_type, a.is_grantable)
          from aclexplode(coalesce(f.proacl, acldefault('f', f.proowner))) a left join pg_roles g on g.oid = a.grantee), '')
    from pg_proc f join every_s s on s.oid = f.pronamespace where f.prokind in ('f', 'p')
  union all
  select 'type', t.oid::regtype::text, t.typtype::text || ' ' || coalesce((select string_agg(e.enumlabel, ',' order by e.enumsortorder) from pg_enum e where e.enumtypid = t.oid), '')
    from pg_type t join every_s s on s.oid = t.typnamespace where t.typtype in ('e', 'd')
  union all
  select 'schema', s.nspname, coalesce((select string_agg(coalesce(g.rolname, 'PUBLIC') || ':' || a.privilege_type || case when a.is_grantable then ':may pass on' else '' end, ' ' order by g.rolname, a.privilege_type, a.is_grantable)
         from pg_namespace n, aclexplode(n.nspacl) a left join pg_roles g on g.oid = a.grantee where n.oid = s.oid and g.rolname is distinct from 'pg_database_owner'), '') from every_s s
  union all
  -- Login is left out: a restored role can't log in until someone sets a password.
  select 'role', rolname::text, 'bypassrls=' || rolbypassrls || ' inherit=' || rolinherit || ' createrole=' || rolcreaterole || ' createdb=' || rolcreatedb
         || ' super=' || rolsuper || ' replication=' || rolreplication || ' settings=' || coalesce(rolconfig::text, '') from pg_roles where rolname !~ :'platform_roles'
  union all
  select 'membership', g.rolname || ' to ' || m.rolname, a.admin_option || ' ' || a.inherit_option || ' ' || a.set_option
    from pg_auth_members a join pg_roles g on g.oid = a.roleid join pg_roles m on m.oid = a.member
    where (g.rolname !~ :'platform_roles' and m.rolname <> 'postgres') or m.rolname !~ :'platform_roles'
  union all
  select 'default grants', s.nspname || ' ' || d.defaclobjtype::text, (select string_agg(coalesce(g.rolname, 'PUBLIC') || ':' || a.privilege_type || case when a.is_grantable then ':may pass on' else '' end, ' ' order by g.rolname, a.privilege_type, a.is_grantable)
         from aclexplode(d.defaclacl) a left join pg_roles g on g.oid = a.grantee)
    from pg_default_acl d join every_s s on s.oid = d.defaclnamespace where d.defaclrole = (select oid from pg_roles where rolname = 'postgres')
  union all
  select 'event trigger', e.evtname, e.evtevent || ' ' || e.evtenabled::text || ' ' || e.evtfoid::regprocedure || ' ' || coalesce(e.evttags::text, '')
    from pg_event_trigger e join pg_proc f on f.oid = e.evtfoid join s on s.oid = f.pronamespace)
select kind || chr(9) || name || chr(9) || md5(v) from facts order by 1;
