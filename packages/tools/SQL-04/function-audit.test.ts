/**
 * SQL-04 function audit (#173). SQL Studio blocks functions by name (logic.ts), on top of the
 * engine's lockdown. A name list fails open: a DuckDB upgrade that adds a function that reads files
 * or changes the engine would pass unnoticed. This test lists every function in the pinned engine,
 * of every kind (table functions and table macros, scalar functions, macros, aggregates and
 * pragmas), and fails, naming it, for any that is neither blocked nor reviewed here.
 *
 * When it fails after an upgrade, look the function up in the DuckDB docs, then either add it to the
 * list for its kind with the reason, or block it in logic.ts (BLOCKED_FUNCTIONS, BLOCKED_FUNCTION or
 * TABLE_NAME_FUNCTIONS) with a test in logic.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { blockedReference, checkStatement, EXPRESSION_TWINS, TABLE_NAME_FUNCTIONS } from './logic.ts';

/**
 * Table functions and table macros reviewed against DuckDB 1.4.3 (the pinned engine) and allowed in
 * a SELECT. None reads or lists files, runs SQL from text, or changes settings or state.
 */
const REVIEWED_SAFE: Record<string, string> = {
  // Generators and row expanders: compute rows from their arguments only.
  generate_series: 'generator',
  range: 'generator',
  repeat: 'generator',
  repeat_row: 'generator',
  unnest: 'expands a list argument',
  json_each: 'expands a JSON value argument',
  json_tree: 'expands a JSON value argument',
  test_all_types: 'fixed test rows',
  test_vector_types: 'test rows from its arguments',
  summary: 'summarizes a subquery result',
  // Read-only catalog and engine introspection. The tab holds only the user's own tables, and the
  // settings it shows are the locked ones; no secret can be created (CREATE SECRET is blocked).
  duckdb_approx_database_count: 'introspection',
  duckdb_columns: 'introspection',
  duckdb_connection_count: 'introspection',
  duckdb_constraints: 'introspection',
  duckdb_databases: 'introspection',
  duckdb_dependencies: 'introspection',
  duckdb_extensions: 'introspection; LOAD and INSTALL are blocked statements',
  duckdb_external_file_cache: 'introspection of cached reads under /user/',
  duckdb_functions: 'introspection',
  duckdb_indexes: 'introspection',
  duckdb_keywords: 'introspection',
  duckdb_log_contexts: 'introspection; logging stays off (enable_logging is blocked)',
  duckdb_logs: 'introspection; logging stays off (enable_logging is blocked)',
  duckdb_logs_parsed: 'macro over duckdb_logs',
  duckdb_memory: 'introspection',
  duckdb_optimizers: 'introspection',
  duckdb_prepared_statements: 'introspection',
  duckdb_schemas: 'introspection',
  duckdb_secret_types: 'introspection',
  duckdb_secrets: 'introspection; no secret can be created',
  duckdb_sequences: 'introspection',
  duckdb_settings: 'introspection; settings are locked',
  duckdb_table_sample: 'introspection',
  duckdb_tables: 'introspection',
  duckdb_temporary_files: 'introspection',
  duckdb_types: 'introspection',
  duckdb_variables: 'introspection',
  duckdb_views: 'introspection',
  which_secret: 'introspection; no secret can be created',
  pragma_collations: 'introspection',
  pragma_database_size: 'introspection',
  pragma_metadata_info: 'introspection',
  pragma_platform: 'introspection',
  pragma_show: 'introspection of a catalog table',
  pragma_storage_info: 'introspection of a catalog table',
  pragma_table_info: 'introspection of a catalog table',
  pragma_user_agent: 'introspection',
  pragma_version: 'introspection',
};

/**
 * Table macros that share their name with an aggregate, scalar function or scalar macro, reviewed
 * against DuckDB 1.4.3. In a FROM clause the name is the table macro; in an expression, the other.
 */
const SHARED_NAMES: Record<string, string> = {
  histogram: 'a guarded table macro (TABLE_NAME_FUNCTIONS) and an aggregate, which runs in expressions (EXPRESSION_TWINS)',
};

const SHARED_HELP =
  'A table macro now shares its name with an aggregate or scalar function. If the macro reads a table or file named in an argument, ' +
  'guard it in TABLE_NAME_FUNCTIONS in logic.ts. Add it to EXPRESSION_TWINS only after checking, as histogram.test.ts does, that the call ' +
  'in an expression runs the ordinary function and opens no file, and that the macro stays refused in every FROM position. Then list it in SHARED_NAMES with the reason.';

/** Names grouped under the reason they are safe, space-separated; a name may appear only once. */
function reviewed(groups: Record<string, string>): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const [reason, list] of Object.entries(groups)) {
    for (const name of list.trim().split(/\s+/)) {
      if (names.has(name)) throw new Error(`${name} is listed twice`);
      names.set(name, reason);
    }
  }
  return names;
}

/**
 * Scalar functions reviewed against DuckDB 1.4.3 and allowed in a query. Each computes its result
 * from its arguments, the user's own tables or the session; none reads or lists files, reaches the
 * network, runs SQL from text or changes a setting.
 */
const REVIEWED_SCALAR = reviewed({
  'operators': '!__postfix !~~ !~~* % & && * ** + - ->> / // <-> << <=> <@ >> @ @> ^ ^@ | || ~ ~~ ~~* ~~~ add subtract multiply divide mod xor',
  'compression the optimizer adds for its own sorts and joins': `
    __internal_compress_integral_ubigint __internal_compress_integral_uinteger __internal_compress_integral_usmallint
    __internal_compress_integral_utinyint __internal_compress_string_hugeint __internal_compress_string_ubigint
    __internal_compress_string_uhugeint __internal_compress_string_uinteger __internal_compress_string_usmallint
    __internal_compress_string_utinyint __internal_decompress_integral_bigint __internal_decompress_integral_hugeint
    __internal_decompress_integral_integer __internal_decompress_integral_smallint __internal_decompress_integral_ubigint
    __internal_decompress_integral_uhugeint __internal_decompress_integral_uinteger __internal_decompress_integral_usmallint
    __internal_decompress_string`,
  'math': `
    abs acos acosh asin asinh atan atan2 atanh bit_count cbrt ceil ceiling cos cosh cot degrees even exp factorial floor
    gamma gcd greatest greatest_common_divisor isfinite isinf isnan lcm least least_common_multiple lgamma ln log log10 log2
    nextafter pi pow power radians round sign signbit sin sinh sqrt tan tanh trunc`,
  'text': `
    ascii bar bit_length char_length character_length chr concat concat_ws contains damerau_levenshtein editdist3 ends_with
    format formatReadableDecimalSize formatReadableSize format_bytes hamming ilike_escape instr jaccard jaro_similarity
    jaro_winkler_similarity lcase left left_grapheme length length_grapheme levenshtein like_escape lower lpad ltrim
    mismatches nfc_normalize not_ilike_escape not_like_escape octet_length ord position prefix printf repeat replace reverse
    right right_grapheme rpad rtrim split starts_with str_split string_split string_to_array strip_accents strlen strpos
    substr substring substring_grapheme suffix translate trim ucase unicode upper url_decode url_encode`,
  'regular expressions': 'regexp_escape regexp_extract regexp_extract_all regexp_full_match regexp_matches regexp_replace regexp_split_to_array str_split_regex string_split_regex',
  'file paths as text only: they split a string and open nothing': 'parse_dirname parse_dirpath parse_filename parse_path',
  'bits, bytes, encodings and hashes': `
    base64 bin bit_position bitstring decode encode from_base64 from_binary from_hex get_bit hash hex md5 md5_number set_bit
    sha1 sha256 to_base to_base64 to_binary to_hex unbin unhex`,
  'random values and ids': 'gen_random_uuid random uuid uuidv4 uuidv7 uuid_extract_timestamp uuid_extract_version',
  'the seed of random() in this session only: no setting, file or other state': 'setseed',
  'dates, times and intervals': `
    age century date_diff date_part date_sub date_trunc datediff datepart datesub datetrunc day dayname dayofmonth dayofweek
    dayofyear decade epoch epoch_ms epoch_ns epoch_us era get_current_timestamp hour isodow isoyear julian last_day make_date
    make_time make_timestamp make_timestamp_ms make_timestamp_ns microsecond millennium millisecond minute month monthname
    nanosecond normalized_interval now quarter second strftime strptime time_bucket timetz_byte_comparable timezone
    timezone_hour timezone_minute to_centuries to_days to_decades to_hours to_microseconds to_millennia to_milliseconds
    to_minutes to_months to_quarters to_seconds to_timestamp to_weeks to_years transaction_timestamp try_strptime week
    weekday weekofyear year yearweek`,
  'lists and arrays': `
    aggregate apply array_aggr array_aggregate array_apply array_cat array_concat array_contains array_cosine_distance
    array_cosine_similarity array_cross_product array_distance array_distinct array_dot_product array_extract array_filter
    array_grade_up array_has array_has_all array_has_any array_indexof array_inner_product array_length
    array_negative_dot_product array_negative_inner_product array_position array_reduce array_resize array_reverse_sort
    array_select array_slice array_sort array_transform array_unique array_value array_where array_zip cardinality
    element_at filter flatten generate_series grade_up len list_aggr list_aggregate list_apply list_cat list_concat
    list_contains list_cosine_distance list_cosine_similarity list_distance list_distinct list_dot_product list_element
    list_extract list_filter list_grade_up list_has list_has_all list_has_any list_indexof list_inner_product
    list_negative_dot_product list_negative_inner_product list_pack list_position list_reduce list_resize list_reverse_sort
    list_select list_slice list_sort list_transform list_unique list_value list_where list_zip range reduce unpivot_list`,
  'maps, structs, unions and variants': `
    map map_concat map_contains map_entries map_extract map_extract_value map_from_entries map_keys map_values remap_struct
    row struct_concat struct_contains struct_extract struct_extract_at struct_has struct_indexof struct_insert struct_pack
    struct_position struct_update union_extract union_tag union_value variant_extract variant_typeof`,
  'enums': 'enum_code enum_first enum_last enum_range enum_range_boundary',
  'JSON values': `
    array_to_json from_json from_json_strict json_array json_array_length json_contains json_exists json_extract
    json_extract_path json_extract_path_text json_extract_string json_keys json_merge_patch json_object json_pretty json_quote
    json_structure json_transform json_transform_strict json_type json_valid json_value row_to_json to_json`,
  'SQL text to and from a parse tree, without binding or running it (checkStatement relies on json_serialize_sql)': 'json_deserialize_sql json_serialize_sql',
  'types and casts': 'can_cast_implicitly cast_to_type replace_type typeof',
  'the engine describing an expression or a value': 'alias constant_or_null create_sort_key stats vector_type',
  'states of aggregates, and helpers of the histogram macros': 'combine finalize equi_width_bins is_histogram_other_bin',
  'parses a log message passed in; logging stays off (enable_logging is blocked)': 'parse_duckdb_log_message',
  'raises an error with the text it is given': 'error',
  'session and catalog details, read-only; settings are locked, and duckdb_settings() shows them too': `
    current_connection_id current_database current_query current_query_id current_schema current_schemas current_setting
    current_transaction_id in_search_path txid_current version`,
  'reads a variable; SET VARIABLE is a blocked statement, so none can be set': 'getvariable',
  'sequences; CREATE SEQUENCE is a blocked statement, so none exists': 'currval nextval',
});

/** Aggregates reviewed against DuckDB 1.4.3: each folds the rows it is given into one value. */
const REVIEWED_AGGREGATE = reviewed({
  'general': `
    any_value arbitrary arg_max arg_max_null arg_min arg_min_null argmax argmin array_agg bit_and bit_or bit_xor
    bitstring_agg bool_and bool_or count count_if count_star countif first group_concat last list listagg max max_by min
    min_by string_agg`,
  'sums and averages': 'avg favg fsum kahan_sum mean product sum sum_no_overflow sumkahan',
  'statistics': `
    approx_count_distinct approx_quantile approx_top_k corr covar_pop covar_samp entropy kurtosis kurtosis_pop mad median
    mode quantile quantile_cont quantile_disc regr_avgx regr_avgy regr_count regr_intercept regr_r2 regr_slope regr_sxx
    regr_sxy regr_syy reservoir_quantile sem skewness stddev stddev_pop stddev_samp var_pop var_samp variance`,
  // The histogram table macro shares the name. In an expression the call is this aggregate and
  // skips the table-name check (EXPRESSION_TWINS); in FROM it is the macro and keeps it.
  'counts of values; shares its name with the guarded histogram table macro': 'histogram histogram_exact',
});

/**
 * Scalar macros reviewed against DuckDB 1.4.3. A macro's body is a query of its own, which the
 * check in logic.ts never sees, so the test below also checks every body against the block list.
 */
const REVIEWED_MACRO = reviewed({
  'lists and arrays, over the list functions': `
    array_append array_intersect array_pop_back array_pop_front array_prepend array_push_back array_push_front
    array_reverse array_to_string array_to_string_comma_default generate_subscripts list_any_value list_append
    list_approx_count_distinct list_avg list_bit_and list_bit_or list_bit_xor list_bool_and list_bool_or list_count
    list_entropy list_first list_histogram list_intersect list_kurtosis list_kurtosis_pop list_last list_mad list_max
    list_median list_min list_mode list_prepend list_product list_reverse list_sem list_skewness list_stddev_pop
    list_stddev_samp list_string_agg list_sum list_var_pop list_var_samp`,
  'math and text': 'date_add fdiv fmod geomean geometric_mean md5_number_lower md5_number_upper nullif round_even roundbankers split_part wavg weighted_avg regexp_split_to_table',
  'JSON values': 'json json_group_array json_group_object json_group_structure',
  'maps': 'map_contains_entry map_contains_value',
  'PostgreSQL compatibility: constants, or reads of the catalog functions reviewed above': `
    col_description current_catalog current_database current_query current_role current_schema current_schemas
    current_user format_pg_type format_type get_block_size has_any_column_privilege has_column_privilege
    has_database_privilege has_foreign_data_wrapper_privilege has_function_privilege has_language_privilege
    has_schema_privilege has_sequence_privilege has_server_privilege has_table_privilege has_tablespace_privilege
    inet_client_addr inet_client_port inet_server_addr inet_server_port map_to_pg_oid obj_description
    pg_collation_is_visible pg_conf_load_time pg_conversion_is_visible pg_function_is_visible pg_get_constraintdef
    pg_get_expr pg_get_viewdef pg_has_role pg_is_other_temp_schema pg_my_temp_schema pg_opclass_is_visible
    pg_operator_is_visible pg_opfamily_is_visible pg_postmaster_start_time pg_size_pretty pg_table_is_visible
    pg_ts_config_is_visible pg_ts_dict_is_visible pg_ts_parser_is_visible pg_ts_template_is_visible pg_type_is_visible
    pg_typeof session_user shobj_description user`,
});

/**
 * Pragmas in DuckDB 1.4.3. They run only as a PRAGMA or CALL statement, and checkStatement refuses
 * both whatever the pragma, as the test below checks for each one. Their table forms (pragma_…) are
 * table functions, reviewed above.
 */
const REVIEWED_PRAGMA = reviewed({
  'runs only as a PRAGMA or CALL statement, both refused': `
    add_parquet_key all_profiling_output collations copy_database database_list database_size
    disable_checkpoint_on_shutdown disable_object_cache disable_optimizer disable_print_progress_bar disable_profile
    disable_profiling disable_progress_bar disable_verification disable_verify_external disable_verify_fetch_row
    disable_verify_parallelism disable_verify_serializer enable_checkpoint_on_shutdown enable_object_cache enable_optimizer
    enable_print_progress_bar enable_profile enable_profiling enable_progress_bar enable_verification extension_versions
    functions import_database metadata_info platform show show_databases show_tables show_tables_expanded storage_info
    table_info user_agent verify_external verify_fetch_row verify_parallelism verify_serializer version`,
});

let engine: NodeDuckDBEngine;
let tableFunctions: string[];
/** Every function in the pinned engine, by its function_type. */
let byType: Map<string, string[]>;

beforeAll(async () => {
  engine = new NodeDuckDBEngine();
  await engine.ready();
  const result = await engine.query(
    `SELECT DISTINCT function_name FROM duckdb_functions() WHERE function_type IN ('table', 'table_macro') ORDER BY 1`,
    { maxRows: 10_000 },
  );
  tableFunctions = result.rows.map((r) => String(r.function_name));
  const all = await engine.query(`SELECT DISTINCT function_type AS t, function_name AS n FROM duckdb_functions() ORDER BY 1, 2`, { maxRows: 10_000 });
  byType = new Map();
  for (const row of all.rows) byType.set(String(row.t), [...(byType.get(String(row.t)) ?? []), String(row.n)]);
}, 60_000);

afterAll(async () => {
  await engine.close();
});

/** How SQL Studio treats a call to `name` with no arguments: blocked, guarded or neither. */
const treatment = (name: string) => blockedReference({ function_name: name, children: [] });

describe('SQL-04 function audit (#173)', () => {
  it('reads the pinned engine’s table functions', () => {
    expect(tableFunctions.length).toBeGreaterThan(50);
    expect(tableFunctions).toContain('read_csv');
  });

  it('blocks or has reviewed every table function and table macro in the pinned engine', () => {
    const unreviewed = tableFunctions.filter((name) => treatment(name) === null && !(name in REVIEWED_SAFE));
    expect(unreviewed, 'New table functions: review each one, then allow it in REVIEWED_SAFE or block it in logic.ts').toEqual([]);
  });

  it('lists only functions that exist and that logic.ts does not already block', () => {
    const stale = Object.keys(REVIEWED_SAFE).filter((name) => !tableFunctions.includes(name));
    const alsoBlocked = Object.keys(REVIEWED_SAFE).filter((name) => treatment(name) !== null);
    expect(stale, 'Gone from the pinned engine: remove from REVIEWED_SAFE').toEqual([]);
    expect(alsoBlocked, 'Blocked in logic.ts: remove from REVIEWED_SAFE').toEqual([]);
  });

  it('guards only table macros that exist', () => {
    for (const name of TABLE_NAME_FUNCTIONS) expect(tableFunctions).toContain(name);
  });

  it('blocks the file readers by name', () => {
    for (const name of ['read_csv', 'read_text', 'read_blob', 'parquet_metadata', 'glob', 'query_table', 'sniff_csv']) {
      expect(tableFunctions).toContain(name);
      expect(treatment(name)?.kind).toBe('function');
    }
  });
});

const UNREVIEWED_HELP =
  'look each one up in the DuckDB docs. If it only computes from its arguments or the user\'s own tables, add it to %LIST% with the reason. ' +
  'If it reads or lists files, reaches the network, runs SQL from text, changes a setting or other state, or reveals anything else, ' +
  'block it in logic.ts (BLOCKED_FUNCTIONS) with a test in logic.test.ts.';

describe.each([
  { kind: 'scalar', list: 'REVIEWED_SCALAR', names: REVIEWED_SCALAR, min: 400 },
  { kind: 'macro', list: 'REVIEWED_MACRO', names: REVIEWED_MACRO, min: 100 },
  { kind: 'aggregate', list: 'REVIEWED_AGGREGATE', names: REVIEWED_AGGREGATE, min: 60 },
  { kind: 'pragma', list: 'REVIEWED_PRAGMA', names: REVIEWED_PRAGMA, min: 40 },
])('SQL-04 function audit: $kind functions', ({ kind, list, names, min }) => {
  // Only a block by name counts here: the histogram aggregate shares a name with a guarded table macro.
  const blocked = (name: string) => treatment(name)?.kind === 'function';
  const found = () => byType.get(kind) ?? [];

  it('reads them from the pinned engine', () => {
    expect(found().length).toBeGreaterThan(min);
  });

  it('blocks or has reviewed every one', () => {
    const unreviewed = found().filter((name) => !blocked(name) && !names.has(name));
    expect(unreviewed, `New ${kind} functions in the pinned engine: ${UNREVIEWED_HELP.replace('%LIST%', list)}`).toEqual([]);
  });

  it('lists only functions that exist and that logic.ts does not already block', () => {
    const stale = [...names.keys()].filter((name) => !found().includes(name));
    const alsoBlocked = [...names.keys()].filter(blocked);
    expect(stale, `Gone from the pinned engine: remove from ${list}`).toEqual([]);
    expect(alsoBlocked, `Blocked in logic.ts: remove from ${list}`).toEqual([]);
  });
});

describe('SQL-04 function audit: what the name check cannot see', () => {
  it('refuses every pragma as a PRAGMA or a CALL statement', async () => {
    const allowed: string[] = [];
    for (const name of byType.get('pragma') ?? []) {
      for (const sql of [`PRAGMA ${name}`, `CALL ${name}()`]) {
        // Refused either way: STATEMENT_BLOCKED, or a syntax error where the name is a keyword (show).
        if ((await checkStatement(engine, sql)) === null) allowed.push(sql);
      }
    }
    expect(allowed).toEqual([]);
  });

  it('finds no blocked function in the body of any macro but the guarded histogram ones', async () => {
    const result = await engine.query(
      `SELECT function_name AS n, function_type AS t, macro_definition AS body FROM duckdb_functions() WHERE function_type IN ('macro', 'table_macro') ORDER BY 1`,
      { maxRows: 10_000 },
    );
    expect(result.rows.length).toBeGreaterThan(100);
    const flagged: string[] = [];
    for (const row of result.rows) {
      const body = String(row.body);
      const verdict = await checkStatement(engine, row.t === 'macro' ? `SELECT ${body}` : body);
      if (verdict && !TABLE_NAME_FUNCTIONS.has(String(row.n))) flagged.push(`${String(row.n)}: ${verdict.message}`);
    }
    expect(flagged, 'A macro whose body calls a blocked function: block the macro by name in logic.ts').toEqual([]);
  });

  it('would notice a new function of any kind', () => {
    // The kinds audited here and above are every kind the pinned engine has.
    expect([...byType.keys()].sort()).toEqual(['aggregate', 'macro', 'pragma', 'scalar', 'table', 'table_macro']);
  });
});

describe('SQL-04 function audit: table macros that share a name', () => {
  const ordinary = () => new Set(['aggregate', 'scalar', 'macro'].flatMap((kind) => byType.get(kind) ?? []));
  const shared = () => (byType.get('table_macro') ?? []).filter((name) => ordinary().has(name)).sort();

  it('has reviewed every table macro that shares its name with an aggregate or scalar function', () => {
    expect(shared(), `${SHARED_HELP} Shared now`).toEqual(Object.keys(SHARED_NAMES).sort());
  });

  it('lets a call skip the table-name check only for a guarded table macro that is also an ordinary function', () => {
    for (const name of EXPRESSION_TWINS) {
      expect(TABLE_NAME_FUNCTIONS.has(name), `${name} is in EXPRESSION_TWINS but not guarded: remove it from EXPRESSION_TWINS`).toBe(true);
      expect(shared(), `${name} is not both a table macro and an aggregate or scalar function in the pinned engine: remove it from EXPRESSION_TWINS`).toContain(name);
    }
  });

  it('checks a guarded name in an expression only when it is an expression twin', () => {
    const call = (name: string) => ({ class: 'FUNCTION', function_name: name, children: [{ class: 'COLUMN_REF', column_names: ['t', 'amount'] }] });
    for (const name of TABLE_NAME_FUNCTIONS) {
      const inExpression = blockedReference(call(name), true);
      expect(inExpression, name).toEqual(EXPRESSION_TWINS.has(name) ? null : { kind: 'table', name: 't.amount' });
      expect(blockedReference(call(name)), name).toEqual({ kind: 'table', name: 't.amount' });
    }
  });
});

describe('SQL-04 histogram macros read only a named table (#173)', () => {
  let path: string;
  beforeAll(async () => {
    path = (await engine.registerFile('t.csv', new TextEncoder().encode('a\n1\n2\n'))).path;
  });

  it.each(['source', 'SOURCE', 'Source'])('checks the named %s argument regardless of case', async (alias) => {
    const sql = (table: string) => `SELECT * FROM histogram(col_name := a, ${alias} := '${table}')`;
    expect(await checkStatement(engine, sql('input'))).toBeNull();
    for (const file of [path, 'https://example.invalid/data.csv']) {
      const verdict = await checkStatement(engine, sql(file));
      expect(verdict?.code).toBe('STATEMENT_BLOCKED');
      expect(verdict?.message).toContain('looks like a file path');
    }
  });

  it.each([
    ['a string path', (p: string) => `SELECT * FROM histogram('${p}', a)`],
    ['histogram_values', (p: string) => `SELECT * FROM histogram_values('${p}', a)`],
    ['a quoted name that is a path', (p: string) => `SELECT * FROM histogram("${p}", a)`],
    ['a call inside a subquery', (p: string) => `SELECT count(*) FROM (SELECT * FROM histogram('${p}', a))`],
  ])('blocks %s', async (_label, sql) => {
    const verdict = await checkStatement(engine, sql(path));
    expect(verdict?.code).toBe('STATEMENT_BLOCKED');
    expect(verdict?.message).toContain('looks like a file path');
  });

  it.each([
    ["SELECT * FROM histogram('/us' || 'er/f1.csv', a)"],
    ["SELECT * FROM histogram(concat('x', '.csv'), a)"],
    ['SELECT * FROM histogram(NULL, a)'],
  ])('blocks a computed table name: %s', async (sql) => {
    const verdict = await checkStatement(engine, sql);
    expect(verdict?.code).toBe('STATEMENT_BLOCKED');
    expect(verdict?.message).toContain("needs its table written out");
  });

  it.each([["SELECT * FROM histogram('input', amount)"], ['SELECT * FROM histogram(input, amount)'], ["SELECT * FROM histogram_values('input', amount, bin_count := 5)"]])(
    'allows the table written out: %s',
    async (sql) => {
      expect(await checkStatement(engine, sql)).toBeNull();
    },
  );
});
