from .utils import normalize_value
from ..core.models import Account

# def commented_out():
class AccountManager:
    def __init__(self, name):
        self.name = name

    async def fetch_account(self, account_id):
        return build_account_record(account_id)

def build_account_record(account_id):
    if account_id:
        return normalize_value(account_id)
    return None
