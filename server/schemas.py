from pydantic import BaseModel, EmailStr, Field, StrictBool
from typing import Any, Literal, Optional


class LoginRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=1, max_length=256)
    # "Remember me": STRICT JSON boolean so a stray string/number can never
    # silently opt a login into the month-long session lifetime.
    rememberMe: StrictBool = False


class UserPublic(BaseModel):
    id: str
    name: str
    # A plain str on purpose: this is the STORED address going out, and writes
    # check it (security.normalize_signin_email). Re-validating it here made one
    # old bad row answer 500 for GET /api/users, /api/auth/me and /api/bootstrap.
    email: str
    role: str
    permissions: dict[str, list[str]] = Field(default_factory=dict)


class LoginResponse(BaseModel):
    user: UserPublic


class AppLoginHandoffRequest(BaseModel):
    """Web -> app handoff for the system-browser app login (Phase 2).

    ``challenge`` is the lowercase-hex SHA-256 of a verifier that only the
    packaged app knows. The authenticated web session sends it here to mint
    a one-time code; the app must later present the matching verifier to
    exchange that code for its own session (PKCE-style binding)."""

    challenge: str = Field(min_length=64, max_length=64, pattern=r"^[0-9a-f]{64}$")
    platform: Optional[str] = Field(default=None, max_length=32)
    # True only from the fresh-login path: the browser tab existed to sign the
    # app in, so its own session is capped to ten minutes after the handoff.
    consumeSession: bool = False


class AppLoginExchangeRequest(BaseModel):
    """App-side exchange of a one-time handoff code + verifier for a session."""

    code: str = Field(min_length=20, max_length=256)
    verifier: str = Field(min_length=20, max_length=256)


class PasswordResetRequest(BaseModel):
    email: EmailStr


class PasswordResetConfirmRequest(BaseModel):
    token: str = Field(min_length=1, max_length=256)
    newPassword: str = Field(min_length=8, max_length=256)


class ChangePasswordRequest(BaseModel):
    currentPassword: str = Field(min_length=1, max_length=256)
    newPassword: str = Field(min_length=8, max_length=256)


class CreateUserRequest(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    email: EmailStr
    password: str = Field(min_length=8, max_length=256)
    role: str = Field(min_length=1, max_length=20)
    permissions: Optional[dict[str, list[str]]] = None


class SetupAdminRequest(BaseModel):
    """First-run creation of the very first Admin, straight from the browser.

    The endpoint is a no-op once ANY user exists, so it cannot be used to
    add admins after setup — it exists only to bootstrap a fresh server
    without needing shell/SSH access."""
    name: str = Field(min_length=1, max_length=100)
    email: EmailStr
    password: str = Field(min_length=8, max_length=256)
    setupToken: Optional[str] = Field(default=None, max_length=256)


class UpdateUserRequest(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=100)
    email: Optional[EmailStr] = None
    password: Optional[str] = Field(default=None, min_length=8, max_length=256)
    role: Optional[str] = Field(default=None, min_length=1, max_length=20)
    permissions: Optional[dict[str, list[str]]] = None
    deleted: Optional[bool] = None
    # What the editor's screen showed: a stale screen gets 409 instead of
    # silently restoring a role or permission another manager just changed.
    # Compared under the row lock only; never stored.
    expectedRole: Optional[str] = Field(default=None, max_length=20)
    expectedPermissions: Optional[dict[str, list[str]]] = None


class EntityCreateRequest(BaseModel):
    id: Optional[str] = Field(default=None, max_length=80)
    data: dict[str, Any]


class EntityUpdateRequest(BaseModel):
    data: dict[str, Any]
    expectedLastModified: Optional[int] = None


class CustomerMergeRequest(BaseModel):
    """Admin-confirmed consolidation of two records for the same person."""

    keepCustomerId: str = Field(min_length=1, max_length=80)
    duplicateCustomerId: str = Field(min_length=1, max_length=80)
    expectedKeepLastModified: int = Field(ge=0)
    expectedDuplicateLastModified: int = Field(ge=0)
    idempotencyKey: str = Field(min_length=8, max_length=120)


class WalletTransferRequest(BaseModel):
    """Server-authoritative wallet transfer.

    Amounts are always integer minor units.  An idempotency key is mandatory
    so a client retry cannot charge the sender twice.
    """

    toUserId: str = Field(min_length=1, max_length=80)
    amountMinor: int = Field(gt=0, le=1_000_000_000_000)
    currency: Literal["LYD", "USD", "EUR"]
    idempotencyKey: str = Field(min_length=8, max_length=120)
    memo: Optional[str] = Field(default=None, max_length=180)


class WalletTopUpRequest(BaseModel):
    """Admin-only credit recorded after receiving funds outside the app."""

    userId: str = Field(min_length=1, max_length=80)
    amountMinor: int = Field(gt=0, le=1_000_000_000_000)
    currency: Literal["LYD", "USD", "EUR"]
    idempotencyKey: str = Field(min_length=8, max_length=120)
    memo: Optional[str] = Field(default=None, max_length=180)


class WalletReversalRequest(BaseModel):
    """Admin-only compensating entry for an immutable ledger row."""

    transactionId: str = Field(min_length=1, max_length=80)
    memo: Optional[str] = Field(default=None, max_length=180)


class SubscriptionPurchaseRequest(BaseModel):
    """Purchase a catalog service using server-owned price and duration."""

    serviceId: str = Field(min_length=1, max_length=80)
    idempotencyKey: str = Field(min_length=8, max_length=120)
    userId: Optional[str] = Field(default=None, min_length=1, max_length=80)


class SubscriptionPlanModel(BaseModel):
    """One sellable plan: a single service or a bundle of services."""

    id: str = Field(min_length=2, max_length=40, pattern=r"^[a-z0-9_:]+$")
    serviceIds: list[str] = Field(min_length=1, max_length=12)
    name: str = Field(min_length=1, max_length=80)
    nameAr: str = Field(min_length=1, max_length=80)
    priceMinor: int = Field(ge=0, le=1_000_000_000_000)
    currency: Literal["LYD"]
    durationDays: int = Field(ge=1, le=3660)
    badge: Optional[str] = Field(default=None, max_length=40)
    savingsPct: Optional[int] = Field(default=None, ge=0, le=95)
    active: bool = True
    sortOrder: int = 0


class PlanCatalogUpdateRequest(BaseModel):
    """Admin catalog save — appended as one versioned appSettings record.

    ``expectedVersion`` is the optimistic-concurrency guard: send the version
    the editor loaded and a second admin's save cannot silently erase yours.
    """

    plans: list[SubscriptionPlanModel] = Field(min_length=1, max_length=50)
    expectedVersion: Optional[int] = Field(default=None, ge=0)


class PlanPurchaseRequest(BaseModel):
    """Purchase a plan (single service or bundle) at server-owned pricing."""

    planId: str = Field(min_length=2, max_length=40)
    idempotencyKey: str = Field(min_length=8, max_length=120)
    userId: Optional[str] = Field(default=None, min_length=1, max_length=80)
    expectedPriceMinor: Optional[int] = Field(default=None, ge=0, le=10**12)  # the price the customer saw


class ClothesOrderMutationRequest(BaseModel):
    """One idempotent, transactional order + inventory operation."""

    action: Literal["create", "update", "status", "payment", "delete"]
    idempotencyKey: str = Field(min_length=8, max_length=120)
    orderId: Optional[str] = Field(default=None, min_length=1, max_length=80)
    expectedLastModified: Optional[int] = None
    status: Optional[str] = Field(default=None, max_length=40)
    paymentStatus: Optional[str] = Field(default=None, max_length=40)
    data: dict[str, Any] = Field(default_factory=dict)


class ClothesShipmentMutationRequest(BaseModel):
    """One idempotent shipment status/delete operation with inventory."""

    action: Literal["status", "delete"]
    idempotencyKey: str = Field(min_length=8, max_length=120)
    shipmentId: str = Field(min_length=1, max_length=80)
    expectedLastModified: int
    status: Optional[str] = Field(default=None, max_length=40)


class ReceiptTransferRequest(BaseModel):
    """Move already-paid receipt credit without minting or losing money."""

    sourceReceiptId: str = Field(min_length=1, max_length=80)
    targetCustomerId: str = Field(min_length=1, max_length=80)
    targetReceiptId: str = Field(min_length=1, max_length=80)
    amountMinorUSD: int = Field(gt=0, le=1_000_000_000)
    idempotencyKey: str = Field(min_length=8, max_length=120)
    expectedSourceLastModified: int = Field(ge=0)
    note: Optional[str] = Field(default=None, max_length=500)


class ReceiptSettlementRequest(BaseModel):
    """Mark a receipt paid and settle every linked ad in one transaction."""

    idempotencyKey: str = Field(min_length=8, max_length=120)
    expectedLastModified: int = Field(ge=0)
    data: dict[str, Any] = Field(default_factory=dict)


class ReceiptCompanyCoverageRequest(BaseModel):
    """Admin-funded reduction of an unpaid customer's receipt liability.

    The amount is integer USD cents.  This operation deliberately does not
    represent a customer payment and therefore must not change the receipt's
    paid/collected provenance.
    """

    amountMinorUSD: int = Field(gt=0, le=1_000_000_000)
    idempotencyKey: str = Field(min_length=8, max_length=120)
    expectedLastModified: int = Field(ge=0)
    reason: str = Field(min_length=1, max_length=500)


class CustomerCompanyCoverageRequest(BaseModel):
    """Admin-funded reduction of a customer's receipt-less ad-spend debt.

    The amount is integer USD cents. ``expectedOutstandingMinorUSD`` is the
    total coverable ad debt the admin saw when confirming — the request is
    refused if the books changed underneath them.
    """

    amountMinorUSD: int = Field(gt=0, le=1_000_000_000)
    idempotencyKey: str = Field(min_length=8, max_length=120)
    expectedOutstandingMinorUSD: int = Field(ge=0)
    reason: str = Field(min_length=1, max_length=500)


class AdMutationRequest(BaseModel):
    """Create/update an ad and its receipt funding in one transaction."""

    action: Literal["create", "update"]
    adId: str = Field(min_length=1, max_length=80)
    idempotencyKey: str = Field(min_length=8, max_length=120)
    expectedLastModified: Optional[int] = Field(default=None, ge=0)
    data: dict[str, Any] = Field(default_factory=dict)


class AdStopRequest(BaseModel):
    """Server-authoritative ad stop/re-stop request, expressed in USD cents.

    ``spentMinorUSD`` is the operator-confirmed final spend.  For a linked Meta
    ad it may intentionally differ from the provider's raw ``metaSpendMinor``.
    """

    spentMinorUSD: int = Field(ge=0, le=1_000_000_000)
    customerInformed: bool = False
    idempotencyKey: str = Field(min_length=8, max_length=120)
    expectedLastModified: int = Field(ge=0)


class AdCampaignSubmitRequest(BaseModel):
    """Optimistic-concurrency guard for a customer campaign submission."""

    expectedLastModified: int = Field(ge=0)
    operationId: str = Field(min_length=8, max_length=120)


class AdCampaignReviewRequest(BaseModel):
    """Server-controlled review transition; it never publishes a Meta ad."""

    expectedLastModified: int = Field(ge=0)
    decision: Literal["Approved", "Changes Requested", "Rejected"]
    note: Optional[str] = Field(default=None, max_length=2000)
    operationId: str = Field(min_length=8, max_length=120)


class AdCampaignStopRequest(BaseModel):
    """Stop an Approved campaign and return unspent budget to the wallet.

    ``refundMinorUSD`` is staff-only: a customer's self-stop always refunds
    the full captured budget (and is only allowed before the ad starts)."""

    expectedLastModified: int = Field(ge=0)
    operationId: str = Field(min_length=8, max_length=120)
    reason: Optional[str] = Field(default=None, max_length=1000)
    refundMinorUSD: Optional[int] = Field(default=None, ge=0)


class AdCampaignPublishStatusRequest(BaseModel):
    """Staff marker: the ad was actually launched (or paused/cleared) on
    Meta by hand. Flips the owner's stop from instant-refund to staff-only."""

    expectedLastModified: int = Field(ge=0)
    operationId: str = Field(min_length=8, max_length=120)
    publishStatus: Literal["live", "paused", ""]
    metaCampaignId: Optional[str] = Field(default=None, max_length=120)


class WalletPaymentRequestCreate(BaseModel):
    """Customer-initiated wallet charge; credited only when the payment is
    confirmed (admin today, payment-gateway callback tomorrow). The method
    is validated against the server-owned catalog in payment_methods.py."""

    amountMinor: int = Field(ge=1, le=1_000_000_000)
    currency: str = Field(min_length=3, max_length=3)
    method: str = Field(min_length=2, max_length=40)
    idempotencyKey: str = Field(min_length=8, max_length=120)
    note: Optional[str] = Field(default=None, max_length=500)


class WalletPaymentRequestDecision(BaseModel):
    """Confirmation payload; providerRef is the bank/gateway's own id."""

    providerRef: Optional[str] = Field(default=None, max_length=120)
    # Admin verified the transfer through the bank itself even though the
    # customer never attached the receipt photo.
    overrideMissingReceipt: bool = False


class WalletPaymentReceiptAttach(BaseModel):
    """The customer's transfer-receipt photo for bank-transfer style methods."""

    photo: str = Field(min_length=32, max_length=8_400_000)
    note: Optional[str] = Field(default=None, max_length=500)


class AdminBulkImportRequest(BaseModel):
    """
    Transactional whole-backup import (admin only).

    Every listed collection is REPLACED in one database transaction:
    - records marked _deleted (or absent from the backup) are soft-deleted
    - all other records are upserted with their backup content
    A failure anywhere rolls back everything — the server can never be left
    half backup / half current data (which the old per-record flow allowed).
    """

    collections: dict[str, list[dict[str, Any]]]


class BatchDeleteItem(BaseModel):
    collection: str = Field(min_length=1, max_length=40)
    id: str = Field(min_length=1, max_length=80)


class BatchDeleteRequest(BaseModel):
    """
    Soft-delete several entities in ONE transaction (all-or-nothing).
    Used by cascade deletes (customer + receipts + ads + linked transfer
    receipts) so a flaky connection cannot leave a cascade half-applied.
    """

    items: list[BatchDeleteItem] = Field(min_length=1, max_length=500)


class AdminRestoreEntityRequest(BaseModel):
    """
    Admin-only restore/replace of an entity with optional metadata.

    This is used by the backup/restore flow to achieve a deterministic restore:
    - Replaces the entire stored data_json (no merge semantics).
    - Can preserve createdAt/createdBy/lastModified from the backup.
    """

    data: dict[str, Any]
    createdAt: Optional[int] = Field(default=None, ge=0, le=8_000_000_000_000)  # epoch ms; the column is a 64-bit integer
    createdBy: Optional[str] = None
    lastModified: Optional[int] = None
    deleted: Optional[bool] = None


class EntityResponse(BaseModel):
    id: str
    type: str
    deleted: bool
    createdAt: int
    createdBy: Optional[str] = None
    lastModified: int
    data: dict[str, Any]


class CustomerMergeResponse(BaseModel):
    customer: EntityResponse
    updatedPages: list[EntityResponse] = Field(default_factory=list)
    updatedReceipts: list[EntityResponse] = Field(default_factory=list)
    updatedAds: list[EntityResponse] = Field(default_factory=list)
    duplicate: EntityResponse
    replayed: bool = False


class ClothesOrderMutationResponse(BaseModel):
    order: EntityResponse
    updatedProducts: list[EntityResponse] = Field(default_factory=list)
    replayed: bool = False


class ClothesShipmentMutationResponse(BaseModel):
    shipment: EntityResponse
    updatedProducts: list[EntityResponse] = Field(default_factory=list)
    replayed: bool = False


class ReceiptTransferResponse(BaseModel):
    sourceReceipt: EntityResponse
    targetReceipt: EntityResponse
    transfer: dict[str, Any]
    replayed: bool = False


class ReceiptSettlementResponse(BaseModel):
    receipt: EntityResponse
    updatedAds: list[EntityResponse] = Field(default_factory=list)
    replayed: bool = False


class ReceiptCompanyCoverageResponse(BaseModel):
    coverage: EntityResponse
    updatedReceipts: list[EntityResponse] = Field(default_factory=list)
    updatedAds: list[EntityResponse] = Field(default_factory=list)
    replayed: bool = False


class CustomerCompanyCoverageResponse(BaseModel):
    coverage: EntityResponse
    updatedReceipts: list[EntityResponse] = Field(default_factory=list)
    updatedAds: list[EntityResponse] = Field(default_factory=list)
    replayed: bool = False


class AdMutationResponse(BaseModel):
    ad: EntityResponse
    updatedReceipts: list[EntityResponse] = Field(default_factory=list)
    replayed: bool = False


class AdStopResponse(BaseModel):
    ad: EntityResponse
    updatedReceipts: list[EntityResponse] = Field(default_factory=list)
    replayed: bool = False


class AdLegacyLydDebtRequest(BaseModel):
    """Price or release an ad's old LYD-only debt (POST /api/ads/{id}/legacy-lyd-debt).

    ``quote`` writes nothing. ``commit`` needs ``idempotencyKey`` and the quoted
    ``expectedRecordMinorUSD``; ``expectedCompanyMinorUSD`` is the quoted company
    share the confirm showed (missing reads 0: a commit that names none saves none);
    a capped price also needs ``acknowledgeCapped``. ``releaseReason`` "cannot_book"
    asks for the explicit audited release, which needs a typed ``reason`` to commit.
    """

    mode: Literal["quote", "commit"]
    expectedLastModified: int = Field(ge=0)
    exchangeRate: Optional[float] = None
    expectedRecordMinorUSD: Optional[int] = Field(default=None, ge=0, le=1_000_000_000)
    expectedCompanyMinorUSD: Optional[int] = Field(default=None, ge=0, le=1_000_000_000)
    idempotencyKey: Optional[str] = Field(default=None, min_length=8, max_length=120)
    acknowledgeCapped: bool = False
    releaseReason: Optional[Literal["cannot_book"]] = None
    reason: Optional[str] = Field(default=None, max_length=500)


class AdLegacyLydDebtQuote(BaseModel):
    action: Literal["price", "release", "review"]
    releaseReason: Optional[Literal["receipt_closed", "already_funded", "cannot_book"]] = None
    reviewReason: Optional[Literal["receipt_unknown", "amount_unknown"]] = None
    receiptId: str
    receiptLabel: str = ""
    receiptVisible: bool = True
    receiptPaid: Optional[bool] = None
    receiptRate: Optional[float] = None
    lydMinor: int
    exchangeRate: Optional[float] = None
    pricedMinorUSD: Optional[int] = None
    recordMinorUSD: int = 0
    # The part of the record the company's earlier coverage of that receipt pays (as a company row).
    companyMinorUSD: int = 0
    # "receipt" stands for "due" and "paid" alike when the caller may not read the receipt (A7).
    recordedAs: Optional[Literal["due", "paid", "stopBaseline", "receipt"]] = None
    capped: bool = False
    rateMismatch: bool = False
    # Both null when the caller may not read the receipt: the warning exists only for an unpaid one (A7).
    budgetWillChange: Optional[bool] = False
    budgetAfterEditMinorUSD: Optional[int] = None
    cannotBookAllowed: bool = False


class AdLegacyLydDebtResponse(BaseModel):
    committed: bool
    quote: AdLegacyLydDebtQuote
    ad: Optional[EntityResponse] = None
    replayed: bool = False


class BootstrapResponse(BaseModel):
    user: UserPublic
    ads: list[dict[str, Any]] = Field(default_factory=list)
    receipts: list[dict[str, Any]] = Field(default_factory=list)
    customers: list[dict[str, Any]] = Field(default_factory=list)
    pages: list[dict[str, Any]] = Field(default_factory=list)
    exchangeRateHistory: list[dict[str, Any]] = Field(default_factory=list)
    logs: list[dict[str, Any]] = Field(default_factory=list)
