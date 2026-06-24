# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A standalone prototype script for the Indusel project that converts Bill-of-Materials (BOM)
matrices exported from Excel/CSV into a MongoDB-ready JSON document. It builds a process-routing
graph (`ruta_procesos`) from the indented hierarchy in each CSV, intended to be reviewed locally
and then uploaded to MongoDB.

This repo is not the application itself — it is a data-import pilot. The downstream consumer is the
Indusel MongoDB stack (see the biometrics backend's own CLAUDE.md in `Api_biometrics/induBack_Biometrics`).

## Commands

```bash
npm install                        # installs csv-parser (only dependency)
node src/global/importador_bom.js  # runs the importer
```

There is no test suite, build step, or lint config (`npm test` is a placeholder that exits 1).

## Input / output contract

- **Input files** must sit in the *current working directory* (paths are `./`-relative, not
  relative to the script). For each reference code `XXXXX` the script reads
  `./Portafolio 2026_archivo 1.xlsx - XXXXX.csv`. These CSV files are not committed.
- The first **5 lines of every CSV are skipped** as junk headers; columns are then assigned by
  position via the explicit `headers` array in `importador_bom.js` (the real CSV header row is
  ignored). Changing the export format means updating that array.
- **Output** is written to `./coleccion_referencias_piloto.json` — one document per reference.
- The set of references processed is hardcoded in `referenciasPiloto`.

## Core algorithm (the part worth understanding)

`procesarReferencia()` reconstructs a parent→child operation graph from a flat, indented BOM using a
**stack (`pilaJerarquia`)**:

- Each row's hierarchy depth comes from the leading number parsed out of the `Nombre` column
  (`nivel_bom`); the node identity is the `BO` (bodega) column.
- Before placing a node, the stack is popped until its top has a strictly smaller level — that top
  is the node's parent. The child records its parent as `siguiente_nodo` ("flows up to"), and the
  parent records the child in `nodos_dependientes_paralelos` ("fed by, in parallel").
- So edges point *upward* toward assembly. At the end, `ruta_procesos` is `reverse()`d so the
  deepest (most upstream) operations come first.
- Deduplication is by `(nodo_id, nivel_bom)`, so multiple BOM lines from the same bodega at the same
  level collapse into one routing node.

When modifying the parsing, keep these invariants in mind: level is derived from `Nombre` text (not a
dedicated column), node identity is `BO`, and the parent relationship depends on rows arriving in
top-down document order.
