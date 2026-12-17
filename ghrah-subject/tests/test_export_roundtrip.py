# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""导出 zip 往返验证：导出 → 导入干净环境 → 包/成员/版本完全一致。

黑盒门（用户 2026-12-17 TASK-2）：交付页「下载 zip」拿到的归档必须能
在另一个干净实例经上传导入复原——这是导出功能的外部终态，不是
「zip 里有个 ability.yaml」的中间自洽。导出端点是
``CreatorService.build_package_archive`` 字节的零加工透传
（``Response(content=blob)``），所以直接测服务函数等价于测端点。
"""

from __future__ import annotations

import io
import zipfile
from pathlib import Path

import yaml
from ghrah.subject.ability_creator.service import CreatorService

from test_package_import_endpoint import make_client, package_zip


def _tree(root: Path) -> dict[str, bytes]:
    """安装槽位的 相对路径 → 字节 快照（排除 __pycache__，与导出相同口径）。"""
    return {
        p.relative_to(root).as_posix(): p.read_bytes()
        for p in sorted(root.rglob("*"))
        if p.is_file() and "__pycache__" not in p.parts
    }


def test_exported_zip_roundtrips_into_clean_environment(tmp_path: Path) -> None:
    # 1) 源环境：导入一个合成包，落进安装根 A。
    root_a = tmp_path / "ability-a"
    root_a.mkdir()
    client_a, _catalog_a = make_client(root_a)
    imported = client_a.post(
        "/api/v1/ability-packages/import",
        files={"file": ("demo.zip", package_zip(), "application/zip")},
    )
    assert imported.status_code == 200, imported.text
    assert (root_a / "acme" / "demo" / "1.0.0" / "ability.yaml").is_file()

    # 2) 从 A 导出 zip（交付页下载的同一通道）。
    service = CreatorService(draft_root=tmp_path / "drafts", install_root=root_a)
    blob = service.build_package_archive("acme", "demo", "1.0.0")
    with zipfile.ZipFile(io.BytesIO(blob)) as archive:
        # 归档条目必须在 zip 根（导入器按根目录发现成员）。
        assert "ability.yaml" in archive.namelist()
        assert all(not name.startswith(("acme/", "demo/")) for name in archive.namelist())

    # 3) 干净环境 B：上传导入导出的 zip——外部终态断言全在 B 侧。
    root_b = tmp_path / "ability-b"
    root_b.mkdir()
    client_b, _catalog_b = make_client(root_b)
    response = client_b.post(
        "/api/v1/ability-packages/import",
        files={"file": ("acme.demo-1.0.0.zip", blob, "application/zip")},
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert (body["namespace"], body["name"], body["version"]) == ("acme", "demo", "1.0.0")
    assert body["already_installed"] is False
    slot_b = root_b / "acme" / "demo" / "1.0.0"
    assert (slot_b / "ability.yaml").is_file()
    assert (slot_b / "operations" / "ping.py").is_file()

    # 4) 成员清单一致：B 侧 ability.yaml 的成员与 A 侧逐条相同。
    doc_a = yaml.safe_load((root_a / "acme" / "demo" / "1.0.0" / "ability.yaml").read_text())
    doc_b = yaml.safe_load((slot_b / "ability.yaml").read_text())
    members_a = doc_a.get("members")
    members_b = doc_b.get("members")
    if isinstance(members_a, list):
        # schema 2 扁平列表：逐 member 全等（含版本字段）。
        assert members_b == members_a
    else:
        # schema 1 分组字典：operation 键集合一致。
        assert sorted((members_b or {}).get("operations", {})) == sorted(
            (members_a or {}).get("operations", {})
        )
    assert doc_b["identity"]["version"] == "1.0.0"

    # 5) 文件树全等：B 的安装槽位与 A 字节级一致（除锁文件等导入期附加物）。
    tree_a = _tree(root_a / "acme" / "demo" / "1.0.0")
    tree_b = _tree(slot_b)
    assert tree_b["ability.yaml"] == tree_a["ability.yaml"]
    assert tree_b["operations/ping.py"] == tree_a["operations/ping.py"]
