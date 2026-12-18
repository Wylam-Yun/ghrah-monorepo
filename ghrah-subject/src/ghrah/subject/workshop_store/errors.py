# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""工坊文档存储的领域错误。"""

from __future__ import annotations


class WorkshopVersionConflictError(Exception):
    """乐观锁版本不匹配；携带服务端当前版本供客户端重新水合。"""

    def __init__(self, current_updated_at: str | None) -> None:
        super().__init__("workshop document was changed by another client")
        self.current_updated_at = current_updated_at
