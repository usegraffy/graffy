import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import sql from 'sql-template-tag';
import {
  getInsert,
  getJsonBuildTrusted,
  getSelectCols,
  getUpdates,
  lookup,
} from '../../sql/clauses.ts';
import expectSql from '../assertSql.ts';

describe('clauses', () => {
  test('insert', () => {
    const data = [
      { a: 1, b: 1 },
      { a: 2, b: 2 },
    ];

    const { cols, vals, updates } = getInsert(data, {
      verCol: 'version',
      schema: { types: { a: 'int8', b: 'float', version: 'int8' } },
      verDefault: 'current_timestamp',
    });
    expectSql(cols, sql`"a", "b", "version"`);
    expectSql(
      vals,
      sql`(${data[0].a} , ${data[0].b} , default), (${data[1].a} , ${data[1].b} , default)`,
    );
    expectSql(
      updates,
      sql`"a" = "excluded"."a", "b" = "excluded"."b", "version" = "excluded"."version"`,
    );
  });

  test('updates', () => {
    const data = { a: 1, b: 1 };

    const options = {
      idCol: 'id',
      verCol: 'version',
      schema: { types: { a: 'int8', b: 'float', version: 'int8' } },
      verDefault: 'current_timestamp',
    };
    const update = getUpdates(data, options);
    expectSql(
      update,
      sql`"a" = ${data.a}, "b" = ${data.b}, "version" =  default`,
    );
  });

  test('jsonBuildObject', () => {
    const data = { a: 1, b: 2, version: sql`default` };
    const query = getJsonBuildTrusted(data);
    expectSql(
      query,
      sql`jsonb_build_object('a', ${'1'}::jsonb, 'b', ${'2'}::jsonb, 'version', default)`,
    );
  });

  test('selectCols', () => {
    const options = {
      idCol: 'id',
      table: test,
      verCol: 'version',
      schema: { types: { a: 'int8', b: 'float', version: 'int8' } },
      verDefault: 'current_timestamp',
    };
    const query = getSelectCols(options);
    expectSql(query, sql`*`);
  });

  test('selectCols_known_columns_and_aggregates', () => {
    const options = {
      schema: {
        types: { a: 'int8', b: 'float', data: 'jsonb' },
      },
    };
    expectSql(
      getSelectCols(options, {
        a: true,
        data: { amount: true },
        $count: true,
        $sum: { a: true, 'data.amount': true },
        $avg: { b: true },
        $max: { a: true },
        $min: { b: true },
        $card: { a: true },
      }),
      sql`"a",
        jsonb_build_object(${'amount'}::text, "data" #> ${['amount']}) AS "data",
        count(*) AS "$count",
        jsonb_build_object(
          ${'a'}::text, sum(("a")::numeric),
          ${'data.amount'}::text, sum((CASE WHEN "data" #> ${['amount']} = 'null'::jsonb
            THEN 0 ELSE ("data" #> ${['amount']})::numeric END)::numeric)
        ) AS "$sum",
        jsonb_build_object(${'b'}::text, avg(("b")::numeric)) AS "$avg",
        jsonb_build_object(${'a'}::text, max(("a")::numeric)) AS "$max",
        jsonb_build_object(${'b'}::text, min(("b")::numeric)) AS "$min",
        jsonb_build_object(${'a'}::text, count(distinct("a"))) AS "$card"`,
    );
  });

  test('selectCols_unknown_column_throws', () => {
    const options = {
      schema: { types: { id: 'text', name: 'text', settings: 'jsonb' } },
    };
    assert.throws(
      () =>
        getSelectCols(options, {
          id: true,
          'name", (SELECT "secret" FROM "other" LIMIT 1) AS "name': true,
        }),
      /pg\.no_column/,
    );
    assert.throws(
      () =>
        getSelectCols(options, {
          'settings.x", (SELECT "secret" FROM "other" LIMIT 1) AS "name': {
            a: true,
          },
        }),
      /pg\.no_column/,
    );
    assert.throws(
      () => getSelectCols(options, { toString: true }),
      /pg\.no_column toString/,
    );
    assert.throws(
      () => getSelectCols(options, { constructor: { a: true } }),
      /pg\.no_column constructor/,
    );
  });

  test('selectCols_aggregate_unknown_column_throws', () => {
    const options = {
      schema: { types: { id: 'text', name: 'text', data: 'jsonb' } },
    };
    for (const agg of ['$sum', '$avg', '$max', '$min', '$card']) {
      assert.throws(
        () =>
          getSelectCols(options, {
            [agg]: { 'id")::numeric), (SELECT 1), sum(("id': true },
          }),
        /pg\.no_column/,
      );
    }
    assert.throws(
      () => getSelectCols(options, { $sum: { 'name.sub': true } }),
      /pg\.cannot_lookup name\.sub/,
    );
  });

  test('lookup_known_column', () => {
    const options = { schema: { types: { name: 'text' } } };
    expectSql(lookup('name', options), sql`"name"`);
  });

  test('lookup_unknown_column_throws', () => {
    const options = { schema: { types: { name: 'text' } } };
    assert.throws(() => lookup('unknown', options), /pg\.no_column unknown/);
  });

  test('lookup_jsonb_path', () => {
    const options = { schema: { types: { data: 'jsonb' } } };
    expectSql(lookup('data.field', options), sql`"data" #> ${['field']}`);
  });

  test('lookup_cube_index', () => {
    const options = { schema: { types: { coords: 'cube' } } };
    expectSql(lookup('coords.0', options), sql`"coords" ~> ${0}`);
  });

  test('lookup_cannot_lookup_throws', () => {
    const options = { schema: { types: { name: 'text' } } };
    assert.throws(
      () => lookup('name.sub', options),
      /pg\.cannot_lookup name\.sub/,
    );
  });

  test('OptimisedJsonBuild', () => {
    const data = {
      name: 1,
      email: 2,
      profile: {
        id: 3,
        name: 4,
      },
    };
    const query = getJsonBuildTrusted(data);
    expectSql(
      query,
      sql`jsonb_build_object('name', ${'1'}::jsonb, 'email', ${'2'}::jsonb, 'profile', ${'{"id":3,"name":4}'}::jsonb)`,
    );
  });
});
