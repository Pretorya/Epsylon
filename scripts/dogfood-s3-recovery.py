# /// script
# requires-python = ">=3.11"
# dependencies = ["boto3==1.45.9", "moto[s3]==5.2.7"]
# ///
"""Disposable Prisma recovery exercise. See docs/dogfood/0.8-runbook.md."""

import argparse
import gzip
import hashlib
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import time
from contextlib import ExitStack
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory

import boto3

ROOT = Path(__file__).resolve().parents[1]
REGION = "fr-par"
IMAGE = "mirror.gcr.io/library/postgres:16-alpine"
ROUTE = """
import { PrismaClient } from "@prisma/client";
export const dynamic = "force-dynamic";
export async function GET() {
  const prisma = new PrismaClient();
  try {
    const rows = await prisma.$queryRaw`
      SELECT current_database() AS db, count(*)::int AS n, sum(id)::int AS total,
             min(marker) AS marker, min(revision) AS revision FROM example`;
    return Response.json(rows[0]);
  } finally { await prisma.$disconnect(); }
}
"""


def require(ok, check):
    if not ok:
        raise RuntimeError(check)


def prepare(work):
    fixture = ROOT / "test/fixtures/next-prisma"
    for folder in ("prisma", "app"):
        shutil.copytree(fixture / folder, work / folder)
    for name in ("package.json", "package-lock.json", "next.config.mjs", ".env.example"):
        shutil.copy(fixture / name, work)
    (work / "app/api/health/route.js").write_text(ROUTE)
    for version, sql in [
        ("001", "CREATE TABLE example (id INTEGER PRIMARY KEY, marker TEXT NOT NULL);"),
        ("002", "ALTER TABLE example ADD COLUMN revision INTEGER NOT NULL DEFAULT 2;"),
    ]:
        migration = work / "prisma/migrations" / version
        migration.mkdir(parents=True)
        (migration / "migration.sql").write_text(sql)
    for command in (["init", "--target", "dokploy"], ["plan"]):
        subprocess.run(
            ["node", ROOT / "dist/cli.js", *command, "--cwd", work],
            check=True,
            stdout=subprocess.DEVNULL,
        )
    dockerfile = work / ".epsylon/Dockerfile"
    dockerfile.write_text(
        dockerfile.read_text().replace("FROM node:", "FROM mirror.gcr.io/library/node:")
    )
    return dockerfile


def storage(args, stack):
    if not args.remote:
        from moto import mock_aws

        stack.enter_context(mock_aws())
        s3 = boto3.client("s3", region_name="us-east-1")
        s3.create_bucket(Bucket=args.bucket)
        return s3
    require(re.fullmatch(r"epsylon-[a-z0-9-]+", args.bucket), "dedicated Epsylon bucket")
    s3 = boto3.client(
        "s3",
        region_name=REGION,
        endpoint_url="https://s3.fr-par.scw.cloud",
        aws_access_key_id=os.environ["S3_ACCESS_KEY_ID"],
        aws_secret_access_key=os.environ["S3_SECRET_ACCESS_KEY"],
    )
    require(
        s3.get_bucket_location(Bucket=args.bucket)["LocationConstraint"] == REGION, "Paris bucket"
    )
    acl = s3.get_bucket_acl(Bucket=args.bucket)
    require(
        all(g["Grantee"].get("ID") == acl["Owner"]["ID"] for g in acl["Grants"]), "owner-only ACL"
    )
    require(
        s3.get_bucket_versioning(Bucket=args.bucket).get("Status") in (None, ""),
        "unversioned bucket",
    )
    return s3


def roundtrip(s3, bucket, prefix, archive, stack):
    key = prefix + "source.sql.gz"

    def inventory():
        result = s3.list_objects_v2(Bucket=bucket, Prefix=prefix)
        require(not result["IsTruncated"], "ambiguous listing")
        return result.get("Contents", [])

    def remove(etag):
        objects = inventory()
        require(
            len(objects) == 1 and objects[0]["Key"] == key and objects[0]["ETag"] == etag,
            "refusing to delete an unexpected object",
        )
        s3.delete_object(Bucket=bucket, Key=key)
        require(not inventory(), "prefix cleanup")
        print("Verified empty run prefix")

    require(not inventory(), "prefix already used")
    digest = hashlib.sha256(archive).digest()
    etag = s3.put_object(Bucket=bucket, Key=key, Body=archive, IfNoneMatch="*")["ETag"]
    stack.callback(remove, etag)
    objects = inventory()
    require(
        len(objects) == 1
        and objects[0]["Key"] == key
        and objects[0]["ETag"] == etag
        and objects[0]["Size"] == len(archive) > 0,
        "expected exactly the uploaded dump",
    )
    data = s3.get_object(Bucket=bucket, Key=key, IfMatch=etag)["Body"].read()
    require(hashlib.sha256(data).digest() == digest, "SHA-256 mismatch")
    dump = gzip.decompress(data)
    require(dump.startswith(b"PGDMP"), "invalid PostgreSQL archive")
    print(
        "Selected source.sql.gz",
        objects[0]["LastModified"].isoformat(),
        len(data),
        "bytes, SHA-256 and gzip OK",
    )
    return dump


def rehearse(args, stack):
    run = "epsylon-08-" + secrets.token_hex(8)
    print("Mode", "SSH + Scaleway Paris" if args.remote else "local + simulated S3", "run", run)
    docker_host = args.remote or "unix:///var/run/docker.sock"

    def docker(*cmd, data=None, env=None, timeout=120):
        # Never pass cloud credentials to Docker or log raw errors, URLs or inspect output.
        process_env = {
            k: os.environ[k] for k in ("PATH", "HOME", "SSH_AUTH_SOCK") if k in os.environ
        }
        process_env.update(env or {})
        return subprocess.run(
            ["docker", "--host", docker_host, *cmd],
            input=data,
            capture_output=True,
            check=True,
            env=process_env,
            timeout=timeout,
        ).stdout

    if args.remote:
        require(
            re.fullmatch(r"ssh://[a-z0-9-]+", args.remote) and args.engine,
            "SSH alias and engine ID",
        )
        require(
            docker("info", "-f", "{{.ID}}").decode().strip() == args.engine,
            "unexpected Docker engine",
        )
        require(
            not docker("ps", "-aq") and not docker("volume", "ls", "-q"), "nonempty test server"
        )
    print("Docker", docker("version", "-f", "{{.Server.Version}}").decode().strip())
    s3 = storage(args, stack)
    work = Path(stack.enter_context(TemporaryDirectory()))
    dockerfile = prepare(work)
    for stage in ("migrator", "runner"):
        print("Building", stage)
        tag = run + "-" + stage
        docker("build", "--target", stage, "-t", tag, "-f", str(dockerfile), str(work), timeout=600)
        stack.callback(docker, "image", "rm", tag)
    docker("network", "create", "--internal", run)
    stack.callback(docker, "network", "rm", run)

    def start(image, alias, **env):
        options = [opt for key in env for opt in ("-e", key)]
        cid = (
            docker(
                "run", "-d", "--network", run, "--network-alias", alias, *options, image, env=env
            )
            .decode()
            .strip()
        )
        require(re.fullmatch("[0-9a-f]{64}", cid), "missing container ID")
        stack.callback(docker, "rm", "-fv", cid)
        return cid

    def sql(cid, name, query):
        return (
            docker(
                "exec",
                "-i",
                cid,
                "psql",
                "-XAt",
                "-U",
                "epsylon",
                "-d",
                name,
                "-v",
                "ON_ERROR_STOP=1",
                data=query.encode(),
            )
            .decode()
            .strip()
        )

    def postgres(name):
        password = secrets.token_hex(20)
        cid = start(
            IMAGE, name, POSTGRES_DB=name, POSTGRES_USER="epsylon", POSTGRES_PASSWORD=password
        )
        for _ in range(60):
            try:
                docker("exec", cid, "pg_isready", "-h", "127.0.0.1", "-U", "epsylon", "-d", name)
                break
            except subprocess.CalledProcessError:
                time.sleep(1)
        return cid, f"postgresql://epsylon:{password}@{name}:5432/{name}"

    source, source_url = postgres("source")
    target, target_url = postgres("recovered")
    identity = "SELECT current_database(), system_identifier FROM pg_control_system()"
    src = sql(source, "source", identity)
    dst = sql(target, "recovered", identity)
    require(
        source != target
        and re.fullmatch(r"source\|\d+", src)
        and re.fullmatch(r"recovered\|\d+", dst)
        and src.split("|")[1] != dst.split("|")[1],
        "ambiguous source/target",
    )
    print(
        "Distinct clusters",
        sql(source, "source", "SHOW server_version"),
        sql(target, "recovered", "SHOW server_version"),
    )
    docker(
        "run",
        "--rm",
        "--network",
        run,
        "-e",
        "DATABASE_URL",
        run + "-migrator",
        env={"DATABASE_URL": source_url},
    )
    history = """SELECT migration_name, checksum FROM _prisma_migrations
                 WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name"""
    expected_history = "\n".join(
        f"{v}|{hashlib.sha256((work / 'prisma/migrations' / v / 'migration.sql').read_bytes()).hexdigest()}"
        for v in ("001", "002")
    )
    require(sql(source, "source", history) == expected_history, "incomplete migrations")
    sql(
        source,
        "source",
        f"INSERT INTO example(id, marker) SELECT i, '{run}' FROM generate_series(1,42) i",
    )
    rows = "SELECT id, revision, marker FROM example ORDER BY id"
    expected_rows = "\n".join(f"{i}|2|{run}" for i in range(1, 43))

    def verify(cid, name, expected):
        require(
            sql(cid, name, identity) == expected
            and sql(cid, name, history) == expected_history
            and sql(cid, name, "SELECT count(*) FROM _prisma_migrations") == "2"
            and sql(cid, name, rows) == expected_rows,
            "database verification failed",
        )

    verify(source, "source", src)
    print("Committed 42 rows after migrations 001 and 002", datetime.now(UTC).isoformat())
    archive = gzip.compress(docker("exec", source, "pg_dump", "-U", "epsylon", "-Fc", "source"))
    dump = roundtrip(s3, args.bucket, run + "/", archive, stack)
    restore = ("exec", "-i", target, "pg_restore")
    docker(*restore, "--list", data=dump)
    empty = """SELECT NOT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
               WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema')
               AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT LIKE 'pg_%'
               AND nspname NOT IN ('information_schema','public'))"""
    require(
        sql(target, "recovered", identity) == dst and sql(target, "recovered", empty) == "t",
        "recovery target changed or is nonempty",
    )
    begin = time.monotonic()
    docker(
        *restore,
        "--single-transaction",
        "--exit-on-error",
        "--no-owner",
        "--no-acl",
        "-U",
        "epsylon",
        "-d",
        "recovered",
        data=dump,
    )
    print("Restored in %.2fs" % (time.monotonic() - begin))
    verify(target, "recovered", dst)
    app = start(run + "-runner", "app", DATABASE_URL=target_url)
    for _ in range(30):
        try:
            body = docker("exec", app, "wget", "-qO-", "http://127.0.0.1:3000/api/health")
            break
        except subprocess.CalledProcessError:
            time.sleep(1)
    else:
        raise RuntimeError("application did not respond")
    require(
        json.loads(body)
        == {"db": "recovered", "n": 42, "total": 903, "marker": run, "revision": 2},
        "unexpected recovered application response",
    )
    verify(source, "source", src)
    print(
        "Recovered application read 42 rows, sum 903, revision 2. Source rows and migration history unchanged."
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--remote", help="ssh://alias for a dedicated empty Docker host")
    parser.add_argument("--engine", help="expected remote Docker engine ID")
    parser.add_argument("--bucket", default="epsylon-local-mock")
    args = parser.parse_args()
    start_time = time.monotonic()
    try:
        with ExitStack() as cleanup:
            rehearse(args, cleanup)
    except Exception as error:  # noqa: BLE001 - never echo provider errors
        # A provider exception may contain credentials. Only report the failed step.
        reason = str(error) if type(error) is RuntimeError else type(error).__name__
        if isinstance(error, subprocess.CalledProcessError):
            reason += (
                " "
                + (error.cmd[3] if error.cmd[0] == "docker" else "CLI")
                + " exit "
                + str(error.returncode)
            )
        sys.exit("Recovery check failed: " + reason + ". Verify run-scoped cleanup.")
    print("Cleanup completed. Total %.1fs" % (time.monotonic() - start_time))
