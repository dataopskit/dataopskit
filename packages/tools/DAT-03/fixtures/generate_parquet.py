"""Rebuild the three Parquet fixtures with the PyArrow 26.0.1 binary wheel."""
from datetime import date, datetime, timezone
from decimal import Decimal
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq


def main():
    if pa.__version__ != "26.0.1":
        raise RuntimeError("Install pyarrow==26.0.1 before regenerating fixtures")
    fields = [
        ("id", pa.int64()),
        ("amount", pa.decimal128(10, 2)),
        ("day", pa.date32()),
        ("local_time", pa.timestamp("us")),
        ("instant", pa.timestamp("us", tz="UTC")),
        ("items", pa.list_(pa.string())),
        ("detail", pa.struct([("tag", pa.string())])),
    ]
    schema = pa.schema(fields)
    timestamp = datetime(2024, 2, 29, 12, 30)
    rows = [
        dict(id=9007199254740993, amount=Decimal("12.50"), day=date(2024, 2, 29),
             local_time=timestamp, instant=timestamp.replace(tzinfo=timezone.utc),
             items=["a", "b"], detail={"tag": "x"}),
        dict(id=None, amount=Decimal("0.50"), day=None, local_time=None,
             instant=None, items=[], detail=None),
        dict(id=None, amount=None, day=None, local_time=None, instant=None,
             items=None, detail={"tag": None}),
    ]
    table = pa.Table.from_pylist(rows, schema=schema)
    for codec in ("snappy", "zstd", "gzip"):
        target = Path(__file__).with_name(f"orders-{codec}.parquet")
        with pq.ParquetWriter(target, schema, compression=codec, version="2.6",
                              store_schema=False) as writer:
            writer.add_key_value_metadata({"fixture": "DataOpsKit"})
            writer.write_table(table, row_group_size=1)
        assert pq.read_table(target).to_pylist() == rows


if __name__ == "__main__":
    main()
