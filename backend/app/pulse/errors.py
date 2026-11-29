from lizysdk.errors import AppError


class ApiError(AppError):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(code=code, message=message)
        self._pulse_status = status

    @property
    def http_status(self) -> int:
        return self._pulse_status


def not_found(what: str, item_id: int) -> ApiError:
    return ApiError(404, "not_found", f"{what}不存在：#{item_id}")
