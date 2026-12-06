"""Servidor web do PDV. Execute: python -m uvicorn web_server:app --host 127.0.0.1 --port 8000"""
from pathlib import Path
from urllib.parse import urlsplit
import os
import secrets
import base64
import binascii
import io
import uuid
import time
import sys
import json
import hashlib
import sqlite3
import zipfile
import shutil
import tempfile
from datetime import datetime, timezone
from threading import Lock
from collections import defaultdict
from PIL import Image, UnidentifiedImageError
from fastapi import FastAPI, HTTPException, Depends, Request
from fastapi.responses import FileResponse, Response
from fastapi import Query
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from core import Store, cents, money

BASE = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
DATA = Path(os.getenv("LOCALAPPDATA", str(Path.home()))) / "PDVLanchonete" if getattr(sys, "frozen", False) else Path(__file__).resolve().parent
DATA.mkdir(parents=True, exist_ok=True)
IMAGES = DATA / 'product_images'
IMAGES.mkdir(exist_ok=True)
PASSWORD = os.getenv("PDV_PASSWORD", "")
PASSWORD_FILE = DATA / "password.json"
if not PASSWORD and not PASSWORD_FILE.exists():
    raise RuntimeError("Defina PDV_PASSWORD ou configure a senha pelo aplicativo Windows.")

def valid_password(value):
    if PASSWORD:
        return secrets.compare_digest(value, PASSWORD)
    settings = json.loads(PASSWORD_FILE.read_text(encoding="utf-8"))
    digest = hashlib.pbkdf2_hmac("sha256", value.encode("utf-8"),
                                bytes.fromhex(settings["salt"]), 300_000)
    return secrets.compare_digest(digest, bytes.fromhex(settings["hash"]))
SESSIONS = {}
FAILED = defaultdict(list)
SESSION_SECONDS = 8 * 60 * 60
WAITER_PASSWORD = os.getenv("PDV_WAITER_PASSWORD", "")
WAITER_SESSIONS = {}
WAITER_FAILED = defaultdict(list)

app = FastAPI(title="PDV Lanchonete", docs_url=None, redoc_url=None)
app.mount("/static", StaticFiles(directory=BASE / "web"), name="static")

def auth(request: Request):
    sid = request.cookies.get("pdv_session", "")
    expires = SESSIONS.get(sid, 0)
    if not sid or expires < time.time():
        raise HTTPException(401, "Faça login para continuar.")
    if request.method not in ("GET", "HEAD", "OPTIONS"):
        # Same-origin request header is required for state-changing operations.
        if request.headers.get("X-PDV-Request") != "1":
            raise HTTPException(403, "Requisição não autorizada.")
        origin = request.headers.get("origin")
        if origin:
            # Proxies HTTPS (HardCloud/Cloudflare) may forward requests as HTTP.
            # Validate the browser Origin against the actual Host header, not
            # request.base_url's internal scheme, without trusting forwarded hosts.
            parsed = urlsplit(origin)
            host = request.headers.get("host", "").lower()
            if parsed.scheme not in ("http", "https") or not parsed.netloc or parsed.netloc.lower() != host or parsed.username or parsed.password or parsed.path not in ("", "/") or parsed.query or parsed.fragment:
                raise HTTPException(403, "Origem não autorizada.")
    SESSIONS[sid] = time.time() + SESSION_SECONDS

def get_store():
    """Uma conexão SQLite independente por requisição, fechada após o uso."""
    db = Store(DATA / "pdv.sqlite3")
    try:
        yield db
    finally:
        db.db.close()

def waiter_auth(request: Request):
    """Aceita caixa ou garçom, mantendo endpoints financeiros só para o caixa."""
    try:
        return auth(request)
    except HTTPException as exc:
        if exc.status_code != 401:
            raise
    sid = request.cookies.get("pdv_waiter", "")
    if not sid or WAITER_SESSIONS.get(sid, 0) < time.time():
        raise HTTPException(401, "Faça login como garçom.")
    if request.method not in ("GET", "HEAD", "OPTIONS"):
        if request.headers.get("X-PDV-Request") != "1":
            raise HTTPException(403, "Requisição não autorizada.")
        origin = request.headers.get("origin")
        if origin:
            # A hospedagem pode receber HTTPS externamente e HTTP internamente.
            # A origem deve corresponder exatamente ao Host solicitado.
            parsed = urlsplit(origin)
            host = request.headers.get("host", "").lower()
            if parsed.scheme not in ("http", "https") or not parsed.netloc or parsed.netloc.lower() != host or parsed.username or parsed.password or parsed.path not in ("", "/") or parsed.query or parsed.fragment:
                raise HTTPException(403, "Origem não autorizada.")
    WAITER_SESSIONS[sid] = time.time() + SESSION_SECONDS


class WaiterLoginInput(BaseModel):
    password: str


@app.post("/api/waiter/login")
def waiter_login(data: WaiterLoginInput, request: Request, response: Response):
    if not WAITER_PASSWORD:
        raise HTTPException(503, "Configure PDV_WAITER_PASSWORD no servidor.")
    ip = request.client.host if request.client else "unknown"
    now = time.time()
    WAITER_FAILED[ip] = [t for t in WAITER_FAILED[ip] if now - t < 900]
    if len(WAITER_FAILED[ip]) >= 8:
        raise HTTPException(429, "Muitas tentativas. Aguarde 15 minutos.")
    if not secrets.compare_digest(data.password, WAITER_PASSWORD):
        WAITER_FAILED[ip].append(now)
        raise HTTPException(401, "Senha do garçom incorreta.")
    WAITER_FAILED.pop(ip, None)
    sid = secrets.token_urlsafe(32)
    WAITER_SESSIONS[sid] = time.time() + SESSION_SECONDS
    response.set_cookie("pdv_waiter", sid, httponly=True, samesite="strict",
                        secure=request.url.scheme == "https", max_age=SESSION_SECONDS, path="/")
    return {"ok": True}


@app.post("/api/waiter/logout", dependencies=[Depends(waiter_auth)])
def waiter_logout(request: Request, response: Response):
    WAITER_SESSIONS.pop(request.cookies.get("pdv_waiter"), None)
    response.delete_cookie("pdv_waiter", path="/")
    return {"ok": True}


class WaiterCategoryInput(BaseModel):
    name: str = Field(min_length=1,max_length=60)

class ProductCategoryInput(BaseModel):
    category_id: int | None = None

@app.get("/api/waiter/categories", dependencies=[Depends(waiter_auth)])
def list_waiter_categories(s: Store = Depends(get_store)):
    return s.waiter_categories()

@app.post("/api/waiter/categories", dependencies=[Depends(auth)])
def add_waiter_category(data: WaiterCategoryInput, s: Store = Depends(get_store)):
    try:
        return {"id":s.create_waiter_category(data.name)}
    except ValueError as exc:
        raise HTTPException(400,str(exc))

@app.delete("/api/waiter/categories/{category_id}", dependencies=[Depends(auth)])
def delete_waiter_category(category_id: int, s: Store = Depends(get_store)):
    try:
        s.delete_waiter_category(category_id)
        return {"ok":True}
    except ValueError as exc:
        raise HTTPException(400,str(exc))

@app.put("/api/products/{product_id}/waiter-category", dependencies=[Depends(auth)])
def assign_waiter_category(product_id: int, data: ProductCategoryInput, s: Store = Depends(get_store)):
    try:
        s.set_waiter_category(product_id,data.category_id)
        return {"ok":True}
    except ValueError as exc:
        raise HTTPException(400,str(exc))


@app.get("/api/waiter/products", dependencies=[Depends(waiter_auth)])
def waiter_products(s: Store = Depends(get_store)):
    return [{"id": p["id"], "name": p["name"], "price": p["price"],
             "image": bool(p["image"]), "stock": p["stock"], "category_id": p["category_id"]} for p in s.products()]


@app.get("/comandas")
def waiter_page():
    return FileResponse(BASE / "web" / "comandas.html", headers={"Cache-Control": "no-cache"})



class LoginInput(BaseModel):
    password: str

@app.post("/api/login")
def login(data: LoginInput, request: Request, response: Response):
    ip = request.client.host if request.client else "unknown"
    now = time.time()
    FAILED[ip] = [t for t in FAILED[ip] if now - t < 900]
    if len(FAILED[ip]) >= 8:
        raise HTTPException(429, "Muitas tentativas. Aguarde 15 minutos.")
    if not valid_password(data.password):
        FAILED[ip].append(now)
        raise HTTPException(401, "Senha incorreta.")
    FAILED.pop(ip, None)
    sid = secrets.token_urlsafe(32)
    SESSIONS[sid] = now + SESSION_SECONDS
    response.set_cookie("pdv_session", sid, httponly=True, samesite="strict",
                        secure=request.url.scheme == "https", max_age=SESSION_SECONDS, path="/")
    return {"ok": True}

@app.post("/api/logout", dependencies=[Depends(auth)])
def logout(request: Request, response: Response):
    SESSIONS.pop(request.cookies.get("pdv_session"), None)
    response.delete_cookie("pdv_session", path="/")
    return {"ok": True}

class MoneyInput(BaseModel):
    amount: str

class MovementInput(MoneyInput):
    kind: str
    note: str

class ProductInput(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    price: str

class NameInput(BaseModel):
    name: str = Field(min_length=1, max_length=120)

class PriceInput(BaseModel):
    price: str

class StockInput(BaseModel):
    quantity: int = Field(ge=0)

class ImageInput(BaseModel):
    data: str

class SaleInput(BaseModel):
    cart: dict[int, int]
    payment: str
    variants: list[dict] = Field(default_factory=list)

@app.get("/")
def home():
    return FileResponse(BASE / "web" / "index.html", headers={"Cache-Control": "no-cache"})

@app.get("/api/state", dependencies=[Depends(auth)])
def state(s: Store = Depends(get_store)):
    session = s.session()
    return {"products": [{"id": p["id"], "name": p["name"], "price": p["price"], "image": bool(p["image"]), "stock": p["stock"]} for p in s.products()],
            "session": {"id": session["id"], "balance": s.balance(session)} if session else None}

@app.post("/api/products", dependencies=[Depends(auth)])
def add_product(data: ProductInput, s: Store = Depends(get_store)):
    try:
        s.add_product(data.name, cents(data.price))
        return {"ok": True}
    except ValueError as exc:
        raise HTTPException(400, str(exc))

@app.put("/api/products/{product_id}/name", dependencies=[Depends(auth)])
def update_product_name(product_id: int, data: NameInput, s: Store = Depends(get_store)):
    try:
        s.rename_product(product_id, data.name)
        return {"ok": True}
    except ValueError as exc:
        raise HTTPException(400, str(exc))

@app.delete("/api/products/{product_id}", dependencies=[Depends(auth)])
def delete_product(product_id: int, s: Store = Depends(get_store)):
    try:
        s.delete_product(product_id)
        return {"ok": True}
    except ValueError as exc:
        raise HTTPException(400, str(exc))

@app.put("/api/products/{product_id}/price", dependencies=[Depends(auth)])
def update_price(product_id: int, data: PriceInput, s: Store = Depends(get_store)):
    try:
        s.set_product_price(product_id, cents(data.price))
        return {"ok": True}
    except ValueError as exc:
        raise HTTPException(400, str(exc))

class ProductCostInput(BaseModel):
    cost: str

@app.get("/api/costs", dependencies=[Depends(auth)])
def list_product_costs(s: Store = Depends(get_store)):
    rows = s.db.execute("""
        SELECT p.id,p.name,p.price,p.cost FROM products p
        WHERE p.active=1 ORDER BY p.name COLLATE NOCASE
    """).fetchall()
    return [dict(row) for row in rows]

@app.put("/api/products/{product_id}/cost", dependencies=[Depends(auth)])
def update_product_cost(product_id: int, data: ProductCostInput, s: Store = Depends(get_store)):
    try:
        cost = cents(data.cost)
    except (ValueError, TypeError) as exc:
        raise HTTPException(400, "Informe um custo válido.") from exc
    if cost < 0:
        raise HTTPException(400, "O custo não pode ser negativo.")
    with s.db:
        cursor = s.db.execute("UPDATE products SET cost=? WHERE id=? AND active=1", (cost,product_id))
        if not cursor.rowcount:
            raise HTTPException(404, "Produto não encontrado.")
    return {"ok": True, "cost": cost}

@app.put("/api/products/{product_id}/stock", dependencies=[Depends(auth)])
def update_stock(product_id: int, data: StockInput, s: Store = Depends(get_store)):
    try:
        s.set_stock(product_id, data.quantity)
        return {"ok": True}
    except ValueError as exc:
        raise HTTPException(400, str(exc))

@app.put("/api/products/{product_id}/image", dependencies=[Depends(waiter_auth)])
def upload_product_image(product_id: int, payload: ImageInput, s: Store = Depends(get_store)):
    if len(payload.data) > 6_000_000:
        raise HTTPException(413, "Imagem muito grande (máximo 4 MB).")
    try:
        raw = base64.b64decode(payload.data, validate=True)
        if len(raw) > 4_000_000:
            raise ValueError("Imagem muito grande.")
        with Image.open(io.BytesIO(raw)) as source:
            if source.format not in ("JPEG", "PNG", "WEBP"):
                raise ValueError("Use JPG, PNG ou WEBP.")
            if source.width * source.height > 20_000_000:
                raise ValueError("Resolução muito alta.")
            source.load()
            image = source.convert("RGB")
            image.thumbnail((800, 800))
            output = io.BytesIO()
            image.save(output, format="JPEG", quality=83, optimize=True)
    except (ValueError, UnidentifiedImageError, OSError, binascii.Error) as exc:
        raise HTTPException(400, "Arquivo de imagem inválido.") from exc
    if not s.db.execute("SELECT 1 FROM products WHERE id=?", (product_id,)).fetchone():
        raise HTTPException(404, "Produto não encontrado.")
    filename = uuid.uuid4().hex + ".jpg"
    (IMAGES / filename).write_bytes(output.getvalue())
    s.set_product_image(product_id, filename)
    return {"ok": True}

@app.get("/api/products/{product_id}/image", dependencies=[Depends(waiter_auth)])
def product_image(product_id: int, s: Store = Depends(get_store)):
    row = s.db.execute("SELECT image FROM products WHERE id=?", (product_id,)).fetchone()
    if not row or not row["image"]:
        raise HTTPException(404, "Imagem não encontrada.")
    path = IMAGES / Path(row["image"]).name
    if not path.is_file():
        raise HTTPException(404, "Imagem não encontrada.")
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "no-store"})

@app.post("/api/open", dependencies=[Depends(auth)])
def open_cash(data: MoneyInput, s: Store = Depends(get_store)):
    try:
        s.open(cents(data.amount))
        return {"ok": True}
    except ValueError as exc:
        raise HTTPException(400, str(exc))

@app.post("/api/movement", dependencies=[Depends(auth)])
def movement(data: MovementInput, s: Store = Depends(get_store)):
    try:
        s.move(data.kind, cents(data.amount), data.note)
        return {"ok": True}
    except ValueError as exc:
        raise HTTPException(400, str(exc))

@app.post("/api/sales", dependencies=[Depends(auth)])
def sale(data: SaleInput, s: Store = Depends(get_store)):
    try:
        sale_id, total = s.sell(data.cart, data.payment, data.variants)
        return {"id": sale_id, "total": total}
    except ValueError as exc:
        raise HTTPException(400, str(exc))

@app.post("/api/close", dependencies=[Depends(auth)])
def close_cash(data: MoneyInput, s: Store = Depends(get_store)):
    try:
        expected, difference = s.close(cents(data.amount))
        return {"expected": expected, "difference": difference}
    except ValueError as exc:
        raise HTTPException(400, str(exc))

@app.delete("/api/sales/{sale_id}", dependencies=[Depends(auth)])
def cancel_sale(sale_id: int, s: Store = Depends(get_store)):
    try:
        s.cancel_sale(sale_id)
        return {"ok": True}
    except ValueError as exc:
        raise HTTPException(400, str(exc))

@app.get("/api/history", dependencies=[Depends(auth)])
def history(date: str | None = None, s: Store = Depends(get_store)):
    from datetime import date as Date
    if date:
        try:
            Date.fromisoformat(date)
        except ValueError:
            raise HTTPException(400, "Data inválida.")
    where = "WHERE cancelled=0 AND date(created)=?" if date else "WHERE cancelled=0"
    sales = s.db.execute("SELECT id,created,payment,total,discount FROM sales " + where + " ORDER BY id DESC" + ("" if date else " LIMIT 100"), (date,) if date else ()).fetchall()
    return [dict(row) for row in sales]

@app.get("/api/inventory", dependencies=[Depends(auth)])
def inventory(s: Store = Depends(get_store)):
    return [{"id": p["id"], "name": p["name"], "stock": p["stock"]} for p in s.products()]

@app.get("/api/sales/{sale_id}/items", dependencies=[Depends(auth)])
def sale_items(sale_id: int, s: Store = Depends(get_store)):
    if not s.db.execute("SELECT 1 FROM sales WHERE id=? AND cancelled=0", (sale_id,)).fetchone():
        raise HTTPException(404, "Venda não encontrada.")
    rows = s.db.execute("SELECT name,price,quantity FROM items WHERE sale_id=? ORDER BY rowid", (sale_id,)).fetchall()
    return [dict(row) for row in rows]

def filtered_sale_lines(s, product_ids=None, date=None):
    from datetime import date as Date
    if date:
        try:
            Date.fromisoformat(date)
        except ValueError:
            raise HTTPException(400, "Data inválida.")
    filters = ["s.cancelled=0"]
    params = []
    if product_ids:
        placeholders = ",".join("?" for _ in product_ids)
        filters.append("i.product_id IN (" + placeholders + ")")
        params.extend(product_ids)
    if date:
        filters.append("date(s.created)=?")
        params.append(date)
    return s.db.execute(
        "SELECT s.id AS sale_id,s.created,s.payment,i.product_id,i.name,i.price,i.quantity "
        "FROM items i JOIN sales s ON s.id=i.sale_id WHERE " + " AND ".join(filters) +
        " ORDER BY s.id DESC,i.rowid", params
    ).fetchall()

@app.get("/api/sales-summary", dependencies=[Depends(auth)])
def sales_summary(product_id: int | None = None, product_ids: list[int] | None = Query(None),
                  date: str | None = None, s: Store = Depends(get_store)):
    selected = list(product_ids or ([] if product_id is None else [product_id]))
    lines = filtered_sale_lines(s, selected, date)
    totals = {}
    for line in lines:
        key = (line["product_id"], line["name"])
        entry = totals.setdefault(key, {"product_id": line["product_id"], "name": line["name"], "quantity": 0, "total": 0})
        entry["quantity"] += line["quantity"]
        entry["total"] += line["quantity"] * line["price"]
    return sorted(totals.values(), key=lambda row: (-row["quantity"], row["name"]))

@app.get("/api/sales-report.pdf", dependencies=[Depends(auth)])
def sales_report_pdf(product_ids: list[int] | None = Query(None), date: str | None = None,
                     s: Store = Depends(get_store)):
    from reportlab.platypus import SimpleDocTemplate, Paragraph, Table, TableStyle, Spacer, KeepTogether
    from reportlab.lib import colors
    from reportlab.lib.styles import getSampleStyleSheet
    from reportlab.lib.enums import TA_RIGHT
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.styles import ParagraphStyle
    from xml.sax.saxutils import escape
    lines = filtered_sale_lines(s, product_ids, date)
    buf = io.BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=A4, rightMargin=35, leftMargin=35, topMargin=38, bottomMargin=38)
    styles = getSampleStyleSheet()
    normal = styles["Normal"]
    normal.fontSize = 9
    normal.leading = 13
    story = [Paragraph("Relatório de vendas", styles["Title"]),
             Paragraph("Data: " + escape(date or "Todos os dias"), normal), Spacer(1, 12)]
    summary = {}
    for line in lines:
        key = (line["product_id"], line["name"])
        record = summary.setdefault(key, [line["name"], 0, 0])
        record[1] += line["quantity"]
        record[2] += line["quantity"] * line["price"]
    story.append(Paragraph("Resumo dos produtos selecionados", styles["Heading2"]))
    def cell(value):
        return Paragraph(escape(str(value)), normal)
    table_rows = [[cell("Produto"), cell("Qtd."), cell("Valor")]]
    for name, quantity, total in sorted(summary.values(), key=lambda x: x[0]):
        table_rows.append([cell(name), cell(quantity), cell(money(total))])
    if len(table_rows) == 1:
        table_rows.append([cell("Nenhuma venda encontrada"), cell(""), cell("")])
    summary_table = Table(table_rows, colWidths=[310, 55, 115], repeatRows=1, hAlign="LEFT")
    summary_table.setStyle(TableStyle([("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#eeeeee")),
                                       ("VALIGN", (0, 0), (-1, -1), "TOP"),
                                       ("BOTTOMPADDING", (0, 0), (-1, -1), 8),
                                       ("LINEBELOW", (0, 0), (-1, 0), 0.7, colors.grey)]))
    story.extend([summary_table, Spacer(1, 12),
                  Paragraph("Total: " + str(sum(v[1] for v in summary.values())) +
                            " unidade(s) - " + money(sum(v[2] for v in summary.values())), styles["Heading3"]),
                  Spacer(1, 10), Paragraph("Detalhamento das vendas", styles["Heading2"])])
    by_sale = {}
    for line in lines:
        by_sale.setdefault(line["sale_id"], []).append(line)
    for sale_id, items in by_sale.items():
        first = items[0]
        parts = [Paragraph("Venda #" + str(sale_id) + " - " + escape(first["created"]) +
                           " - " + escape(first["payment"]), styles["Heading3"])]
        for item in items:
            parts.append(Paragraph(str(item["quantity"]) + " x " + escape(item["name"]) +
                                   " - " + money(item["quantity"] * item["price"]), normal))
        parts.append(Paragraph("Subtotal selecionado: " +
                               money(sum(x["quantity"] * x["price"] for x in items)), normal))
        parts.append(Spacer(1, 9))
        story.append(KeepTogether(parts))
    if not by_sale:
        story.append(Paragraph("Nenhuma venda encontrada.", normal))
    doc.build(story)
    return Response(buf.getvalue(), media_type="application/pdf",
                    headers={"Content-Disposition": 'attachment; filename="relatorio-vendas.pdf"',
                             "Cache-Control": "no-store"})

class TabInput(BaseModel):
    customer: str = Field(min_length=1, max_length=120)
    request_id: str | None = Field(default=None, max_length=100)

class TabItemInput(BaseModel):
    product_id: int
    choices: dict[str,int] = Field(default_factory=dict)

class TabCloseInput(BaseModel):
    payment: str
    discount: int = 0
    expected_total: int | None = None

class VariantNameInput(BaseModel):
    name: str = Field(min_length=1,max_length=80)

@app.get("/api/products/{product_id}/variants", dependencies=[Depends(waiter_auth)])
def get_variants(product_id: int, s: Store = Depends(get_store)):
    return s.variant_groups(product_id)

@app.post("/api/products/{product_id}/variants", dependencies=[Depends(auth)])
def create_variant(product_id: int, data: VariantNameInput, s: Store = Depends(get_store)):
    try: return {"id":s.add_variant_group(product_id,data.name)}
    except ValueError as exc: raise HTTPException(400,str(exc))

@app.post("/api/variants/{group_id}/options", dependencies=[Depends(auth)])
def create_variant_option(group_id: int, data: VariantNameInput, s: Store = Depends(get_store)):
    try: return {"id":s.add_variant_option(group_id,data.name)}
    except ValueError as exc: raise HTTPException(400,str(exc))

@app.delete("/api/variants/{group_id}", dependencies=[Depends(auth)])
def remove_variant(group_id: int, s: Store = Depends(get_store)):
    s.delete_variant_group(group_id)
    return {"ok":True}

@app.delete("/api/variant-options/{option_id}", dependencies=[Depends(auth)])
def remove_variant_option(option_id: int, s: Store = Depends(get_store)):
    s.delete_variant_option(option_id)
    return {"ok":True}

@app.delete("/api/tabs/{tab_id}/variant-items/{variant_id}", dependencies=[Depends(waiter_auth)])
def remove_variant_from_tab(tab_id: int, variant_id: int, s: Store = Depends(get_store)):
    try:
        s.remove_variant_item(tab_id,variant_id)
        return {"ok":True}
    except ValueError as exc: raise HTTPException(400,str(exc))


@app.get("/api/tabs", dependencies=[Depends(waiter_auth)])
def list_tabs(s: Store = Depends(get_store)):
    return s.tabs()

@app.post("/api/tabs", dependencies=[Depends(waiter_auth)])
def new_tab(data: TabInput, s: Store = Depends(get_store)):
    try:
        return {"id": s.create_tab(data.customer, data.request_id)}
    except ValueError as exc:
        raise HTTPException(400, str(exc))

@app.get("/api/tabs/daily-summary", dependencies=[Depends(auth)])
def daily_tab_summary(s: Store = Depends(get_store)):
    # SQLite CURRENT_TIMESTAMP stores UTC; Brasília is UTC-03.
    row = s.db.execute("""
        SELECT
          COALESCE(SUM(CASE WHEN t.closed IS NULL THEN
            (SELECT COALESCE(SUM(price*quantity),0) FROM tab_items WHERE tab_id=t.id)
            + (SELECT COALESCE(SUM(price*quantity),0) FROM tab_variant_items WHERE tab_id=t.id)
            ELSE 0 END),0) AS pending,
          COALESCE(SUM(CASE WHEN t.closed IS NOT NULL AND s.cancelled=0 THEN s.total ELSE 0 END),0) AS received
        FROM tabs t LEFT JOIN sales s ON s.id=t.sale_id
        WHERE date(t.created,'-3 hours')=date('now','-3 hours')
    """).fetchone()
    return {"pending": row["pending"], "received": row["received"],
            "total": row["pending"] + row["received"]}

@app.get("/api/tabs/{tab_id}", dependencies=[Depends(waiter_auth)])
def get_tab(tab_id: int, s: Store = Depends(get_store)):
    try:
        return s.tab_items(tab_id)
    except ValueError as exc:
        raise HTTPException(404, str(exc))

@app.post("/api/tabs/{tab_id}/items", dependencies=[Depends(waiter_auth)])
def add_to_tab(tab_id: int, data: TabItemInput, s: Store = Depends(get_store)):
    try:
        s.add_tab_item(tab_id, data.product_id, data.choices)
        return {"ok": True}
    except ValueError as exc:
        raise HTTPException(400, str(exc))

@app.delete("/api/tabs/{tab_id}/items/{product_id}", dependencies=[Depends(waiter_auth)])
def remove_from_tab(tab_id: int, product_id: int, s: Store = Depends(get_store)):
    try:
        s.remove_tab_item(tab_id, product_id)
        return {"ok": True}
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@app.delete("/api/tabs/{tab_id}/checkout-items/{product_id}", dependencies=[Depends(auth)])
def remove_checkout_product(tab_id: int, product_id: int, s: Store = Depends(get_store)):
    try:
        s.remove_checkout_item(tab_id, product_id=product_id)
        return {"ok": True}
    except ValueError as exc:
        raise HTTPException(400, str(exc))

@app.delete("/api/tabs/{tab_id}/checkout-variants/{variant_id}", dependencies=[Depends(auth)])
def remove_checkout_variant(tab_id: int, variant_id: int, s: Store = Depends(get_store)):
    try:
        s.remove_checkout_item(tab_id, variant_id=variant_id)
        return {"ok": True}
    except ValueError as exc:
        raise HTTPException(400, str(exc))


def windows_printers():
    if os.name != "nt":
        return []
    import ctypes
    from ctypes import wintypes
    spool = ctypes.WinDLL("winspool.drv", use_last_error=True)
    class PRINTER_INFO_4(ctypes.Structure):
        _fields_ = [("pPrinterName", wintypes.LPWSTR), ("pServerName", wintypes.LPWSTR),
                    ("Attributes", wintypes.DWORD)]
    spool.EnumPrintersW.argtypes = [wintypes.DWORD, wintypes.LPWSTR, wintypes.DWORD,
                                   ctypes.c_void_p, wintypes.DWORD,
                                   ctypes.POINTER(wintypes.DWORD), ctypes.POINTER(wintypes.DWORD)]
    spool.EnumPrintersW.restype = wintypes.BOOL
    needed, returned = wintypes.DWORD(), wintypes.DWORD()
    spool.EnumPrintersW(2 | 4, None, 4, None, 0, ctypes.byref(needed), ctypes.byref(returned))
    if not needed.value:
        return []
    buffer = ctypes.create_string_buffer(needed.value)
    if not spool.EnumPrintersW(2 | 4, None, 4, buffer, needed.value,
                               ctypes.byref(needed), ctypes.byref(returned)):
        raise OSError(ctypes.get_last_error(), "Falha ao listar impressoras")
    printers = ctypes.cast(buffer, ctypes.POINTER(PRINTER_INFO_4))
    return sorted({printers[i].pPrinterName for i in range(returned.value)
                   if printers[i].pPrinterName}, key=str.casefold)

class PrinterSettingsInput(BaseModel):
    printer: str = Field(min_length=1, max_length=255)

@app.get("/api/settings/printers", dependencies=[Depends(auth)])
def get_printer_settings(s: Store = Depends(get_store)):
    row = s.db.execute("SELECT value FROM settings WHERE key='kitchen_printer'").fetchone()
    return {"printers": windows_printers(),
            "selected": row["value"] if row else os.getenv("PDV_KITCHEN_PRINTER", "")}

@app.put("/api/settings/printers", dependencies=[Depends(auth)])
def save_printer_settings(data: PrinterSettingsInput, s: Store = Depends(get_store)):
    name = data.printer.strip()
    if name not in windows_printers():
        raise HTTPException(400, "Selecione uma impressora instalada no computador do PDV.")
    with s.db:
        s.db.execute("INSERT INTO settings(key,value) VALUES ('kitchen_printer',?) "
                     "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (name,))
    return {"ok": True, "selected": name}

class EstablishmentInput(BaseModel):
    name: str = Field(min_length=1, max_length=120)

class EstablishmentLogoInput(BaseModel):
    data: str = Field(min_length=1, max_length=6_000_000)

@app.get("/api/establishment")
def get_establishment(s: Store = Depends(get_store)):
    values = dict(s.db.execute("SELECT key,value FROM settings WHERE key IN ('establishment_name','establishment_logo')").fetchall())
    return {"name": values.get("establishment_name", "Piscibar do João"), "logo": bool(values.get("establishment_logo"))}

@app.put("/api/settings/establishment", dependencies=[Depends(auth)])
def save_establishment(data: EstablishmentInput, s: Store = Depends(get_store)):
    name = data.name.strip()
    if not name:
        raise HTTPException(400, "Informe o nome do estabelecimento.")
    with s.db:
        s.db.execute("INSERT INTO settings(key,value) VALUES ('establishment_name',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (name,))
    return {"ok": True, "name": name}

@app.put("/api/settings/establishment/logo", dependencies=[Depends(auth)])
def save_establishment_logo(data: EstablishmentLogoInput, s: Store = Depends(get_store)):
    try:
        raw = base64.b64decode(data.data, validate=True)
        if len(raw) > 4_000_000:
            raise ValueError("Arquivo muito grande.")
        with Image.open(io.BytesIO(raw)) as source:
            if source.format not in ("JPEG", "PNG", "WEBP") or source.width * source.height > 20_000_000:
                raise ValueError("Formato ou resolução inválidos.")
            source.load()
            image = source.convert("RGBA")
            image.thumbnail((600, 600))
            output = io.BytesIO()
            image.save(output, format="PNG", optimize=True)
    except (ValueError, UnidentifiedImageError, OSError, binascii.Error) as exc:
        raise HTTPException(400, "Logo inválida. Use JPG, PNG ou WEBP de até 4 MB.") from exc
    filename = "establishment_logo.png"
    (DATA / filename).write_bytes(output.getvalue())
    with s.db:
        s.db.execute("INSERT INTO settings(key,value) VALUES ('establishment_logo',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (filename,))
    return {"ok": True}

@app.delete("/api/settings/establishment/logo", dependencies=[Depends(auth)])
def delete_establishment_logo(s: Store = Depends(get_store)):
    with s.db:
        s.db.execute("DELETE FROM settings WHERE key='establishment_logo'")
    return {"ok": True}

@app.get("/api/establishment/logo")
def get_establishment_logo(s: Store = Depends(get_store)):
    row = s.db.execute("SELECT value FROM settings WHERE key='establishment_logo'").fetchone()
    if not row:
        raise HTTPException(404, "Logo não cadastrada.")
    path = DATA / Path(row["value"]).name
    if not path.is_file():
        raise HTTPException(404, "Logo não encontrada.")
    return FileResponse(path, media_type="image/png", headers={"Cache-Control": "no-store"})

def print_kitchen_raw(content: str, printer_name: str):
    """Envia ESC/POS diretamente para a fila de impressao do Windows."""
    if os.name != "nt":
        raise RuntimeError("A impressora da cozinha requer Windows.")
    import ctypes
    from ctypes import wintypes
    if not printer_name:
        raise RuntimeError("Selecione a impressora em Configurações do PDV.")
    winspool = ctypes.WinDLL("winspool.drv", use_last_error=True)
    class DOC_INFO_1(ctypes.Structure):
        _fields_ = [("pDocName", wintypes.LPWSTR), ("pOutputFile", wintypes.LPWSTR),
                    ("pDatatype", wintypes.LPWSTR)]
    winspool.OpenPrinterW.argtypes = [wintypes.LPWSTR, ctypes.POINTER(wintypes.HANDLE), ctypes.c_void_p]
    winspool.OpenPrinterW.restype = wintypes.BOOL
    winspool.StartDocPrinterW.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(DOC_INFO_1)]
    winspool.StartDocPrinterW.restype = wintypes.DWORD
    winspool.StartPagePrinter.argtypes = [wintypes.HANDLE]
    winspool.StartPagePrinter.restype = wintypes.BOOL
    winspool.WritePrinter.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
    winspool.WritePrinter.restype = wintypes.BOOL
    winspool.EndPagePrinter.argtypes = [wintypes.HANDLE]
    winspool.EndDocPrinter.argtypes = [wintypes.HANDLE]
    winspool.ClosePrinter.argtypes = [wintypes.HANDLE]
    handle = wintypes.HANDLE()
    if not winspool.OpenPrinterW(printer_name, ctypes.byref(handle), None):
        raise OSError(ctypes.get_last_error(), "Impressora da cozinha não encontrada: " + printer_name)
    try:
        info = DOC_INFO_1("Pedido da cozinha", None, "RAW")
        if not winspool.StartDocPrinterW(handle, 1, ctypes.byref(info)):
            raise OSError(ctypes.get_last_error(), "Falha ao iniciar impressão")
        try:
            if not winspool.StartPagePrinter(handle):
                raise OSError(ctypes.get_last_error(), "Falha ao iniciar página")
            try:
                # CP850 suporta caracteres portugueses na maioria das impressoras ESC/POS.
                data = b"\x1b@" + b"\x1bt\x02" + content.encode("cp850", errors="replace") + b"\n\n\n"
                buffer = ctypes.create_string_buffer(data)
                written = wintypes.DWORD()
                if not winspool.WritePrinter(handle, buffer, len(data), ctypes.byref(written)) or written.value != len(data):
                    raise OSError(ctypes.get_last_error(), "Falha ao enviar pedido à impressora")
            finally:
                winspool.EndPagePrinter(handle)
        finally:
            winspool.EndDocPrinter(handle)
    finally:
        winspool.ClosePrinter(handle)

@app.post("/api/tabs/{tab_id}/kitchen", dependencies=[Depends(waiter_auth)])
def send_tab_to_kitchen(tab_id: int, s: Store = Depends(get_store)):
    try:
        row = s.db.execute("SELECT value FROM settings WHERE key='kitchen_printer'").fetchone()
        name = row["value"] if row else os.getenv("PDV_KITCHEN_PRINTER", "")
        return s.send_kitchen(tab_id, lambda content: print_kitchen_raw(content, name))
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    except (OSError, RuntimeError) as exc:
        raise HTTPException(503, "Impressão não concluída: " + str(exc))

# Agente local de impressão: token exclusivo configurado no servidor.
PRINT_AGENT_TOKEN = os.getenv("PDV_PRINT_AGENT_TOKEN", "")

@app.get("/api/settings/print-agent-status", dependencies=[Depends(auth)])
def print_agent_status():
    return {"token_configured": bool(PRINT_AGENT_TOKEN),
            "token_length": len(PRINT_AGENT_TOKEN),
            "surrounding_whitespace": PRINT_AGENT_TOKEN != PRINT_AGENT_TOKEN.strip()}

def print_agent_auth(request: Request):
    supplied = request.headers.get("X-PDV-Print-Agent", "")
    if not PRINT_AGENT_TOKEN or not supplied or not secrets.compare_digest(supplied, PRINT_AGENT_TOKEN):
        raise HTTPException(401, "Agente de impressão não autorizado.")

class PrintAgentResult(BaseModel):
    ok: bool
    error: str = ""

@app.get("/api/print-agent/next", dependencies=[Depends(print_agent_auth)])
def print_agent_next(s: Store = Depends(get_store)):
    row = s.db.execute(
        "SELECT id,tab_id,content FROM kitchen_prints WHERE printed_at IS NULL ORDER BY id LIMIT 1"
    ).fetchone()
    return {"job": dict(row) if row else None}

@app.post("/api/print-agent/{job_id}/result", dependencies=[Depends(print_agent_auth)])
def print_agent_result(job_id: int, data: PrintAgentResult, s: Store = Depends(get_store)):
    row = s.db.execute("SELECT id,tab_id FROM kitchen_prints WHERE id=? AND printed_at IS NULL", (job_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Pedido já processado ou inexistente.")
    with s.db:
        if data.ok:
            s.db.execute("UPDATE kitchen_prints SET printed_at=CURRENT_TIMESTAMP,print_error=NULL WHERE id=?", (job_id,))
        else:
            s.db.execute("UPDATE kitchen_prints SET print_error=? WHERE id=?", (data.error[:500] or "Erro desconhecido",job_id))
    return {"ok": True}

@app.get("/api/settings/print-queue", dependencies=[Depends(auth)])
def print_queue(s: Store = Depends(get_store)):
    rows = s.db.execute("SELECT id,tab_id,content,print_error FROM kitchen_prints WHERE printed_at IS NULL ORDER BY id").fetchall()
    return {"jobs": [dict(row) for row in rows]}

@app.post("/api/settings/print-queue/clear", dependencies=[Depends(auth)])
def clear_print_queue(s: Store = Depends(get_store)):
    with s.db:
        result = s.db.execute("UPDATE kitchen_prints SET printed_at=CURRENT_TIMESTAMP,print_error=NULL WHERE printed_at IS NULL")
    return {"cleared": result.rowcount}

@app.get("/api/settings/kitchen-alerts", dependencies=[Depends(auth)])
def kitchen_alerts(s: Store = Depends(get_store)):
    s.db.execute("""CREATE TABLE IF NOT EXISTS kitchen_print_failures
        (id INTEGER PRIMARY KEY, tab_id INTEGER NOT NULL,
         created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, error TEXT NOT NULL)""")
    rows = s.db.execute("SELECT id,tab_id,created,error FROM kitchen_print_failures ORDER BY id DESC LIMIT 20").fetchall()
    return {"alerts": [dict(row) for row in rows]}

@app.delete("/api/settings/kitchen-alerts", dependencies=[Depends(auth)])
def clear_kitchen_alerts(s: Store = Depends(get_store)):
    s.db.execute("""CREATE TABLE IF NOT EXISTS kitchen_print_failures
        (id INTEGER PRIMARY KEY, tab_id INTEGER NOT NULL,
         created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, error TEXT NOT NULL)""")
    with s.db:
        s.db.execute("DELETE FROM kitchen_print_failures")
    return {"ok": True}

def format_customer_receipt(tab_id: int, s: Store):
    from datetime import datetime
    tab = s.db.execute(
        "SELECT customer FROM tabs WHERE id=? AND closed IS NULL", (tab_id,)).fetchone()
    if not tab:
        raise ValueError("Comanda não encontrada ou já fechada.")
    items = list(s.db.execute("SELECT name,price,quantity FROM tab_items WHERE tab_id=? ORDER BY name",(tab_id,)).fetchall()) + list(s.db.execute("SELECT name || ' (' || choices || ')' AS name,price,quantity FROM tab_variant_items WHERE tab_id=? ORDER BY id",(tab_id,)).fetchall())
    if not items:
        raise ValueError("Comanda sem produtos.")
    width = 32
    lines = ["PISCIBAR DO JOAO", "CONTA DO CLIENTE", "-" * width,
             "COMANDA #" + str(tab_id), "Cliente: " + tab["customer"],
             datetime.now().strftime("%d/%m/%Y %H:%M"), "-" * width]
    total = 0
    for item in items:
        subtotal = item["price"] * item["quantity"]
        total += subtotal
        name = item["name"].strip()
        # Quebra nomes longos para evitar corte no papel de 58 mm.
        while len(name) > width:
            lines.append(name[:width])
            name = name[width:]
        if name:
            lines.append(name)
        amount = money(subtotal)
        prefix = str(item["quantity"]) + " x " + money(item["price"])
        lines.append(prefix + " " * max(1, width - len(prefix) - len(amount)) + amount)
    lines += ["-" * width, "TOTAL: " + money(total), "-" * width,
              "CONFERENCIA DE CONSUMO", "Pagamento nao realizado", "", "", ""]
    return "\n".join(lines)

@app.post("/api/tabs/{tab_id}/print-bill", dependencies=[Depends(auth)])
def print_customer_bill(tab_id: int, s: Store = Depends(get_store)):
    try:
        content = format_customer_receipt(tab_id, s)
        row = s.db.execute("SELECT value FROM settings WHERE key='kitchen_printer'").fetchone()
        name = row["value"] if row else os.getenv("PDV_KITCHEN_PRINTER", "")
        print_kitchen_raw(content, name)
        return {"ok": True}
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    except (OSError, RuntimeError) as exc:
        raise HTTPException(503, "Não foi possível imprimir a conta: " + str(exc))

@app.post("/api/tabs/{tab_id}/close", dependencies=[Depends(waiter_auth)])
def finish_tab(tab_id: int, data: TabCloseInput, s: Store = Depends(get_store)):
    try:
        sale_id,total = s.close_tab(tab_id, data.payment, data.discount, data.expected_total)
        return {"id": sale_id, "total": total}
    except ValueError as exc:
        raise HTTPException(400, str(exc))



@app.get("/api/closed-tab-notices", dependencies=[Depends(auth)])
def closed_tab_notices(after: int | None = None, s: Store = Depends(get_store)):
    if after is None:
        return {"cursor": s.db.execute("SELECT COALESCE(MAX(id),0) FROM sales").fetchone()[0], "items": []}
    rows = s.db.execute("SELECT s.id, t.customer, s.payment, s.total FROM tabs t JOIN sales s ON s.id=t.sale_id WHERE s.id>? AND s.cancelled=0 ORDER BY s.id LIMIT 200", (after,)).fetchall()
    return {"cursor": rows[-1]["id"] if rows else after, "items": [dict(row) for row in rows]}

# Exportação e importação para migração entre instalações do PDV.
TRANSFER_LOCK = Lock()
TRANSFER_LIMIT = 150 * 1024 * 1024

@app.get("/api/settings/transfer/export", dependencies=[Depends(auth)])
def export_transfer():
    with TRANSFER_LOCK:
        output = io.BytesIO()
        with tempfile.TemporaryDirectory() as temp:
            snapshot = Path(temp) / "pdv.sqlite3"
            source = sqlite3.connect(str(DATA / "pdv.sqlite3"), timeout=30)
            try:
                target = sqlite3.connect(str(snapshot))
                try:
                    source.backup(target)
                finally:
                    target.close()
            finally:
                source.close()
            with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED, compresslevel=5) as archive:
                archive.write(snapshot, "pdv.sqlite3")
                for photo in IMAGES.iterdir():
                    if photo.is_file() and not photo.is_symlink():
                        archive.write(photo, "product_images/" + photo.name)
                logo = DATA / "establishment_logo.png"
                if logo.is_file():
                    archive.write(logo, "establishment_logo.png")
                archive.writestr("backup_info.json", json.dumps({"format": "pdv-transfer-v1", "created_at": datetime.now(timezone.utc).isoformat()}))
        filename = "backup-pdv-" + datetime.now().strftime("%Y%m%d-%H%M%S") + ".zip"
        return Response(content=output.getvalue(), media_type="application/zip",
                        headers={"Content-Disposition": 'attachment; filename="' + filename + '"',
                                 "Cache-Control": "no-store"})

@app.post("/api/settings/transfer/import", dependencies=[Depends(auth)])
async def import_transfer(request: Request):
    if request.headers.get("content-length") and int(request.headers["content-length"]) > TRANSFER_LIMIT:
        raise HTTPException(413, "Arquivo muito grande (limite 150 MB).")
    payload = await request.body()
    if len(payload) > TRANSFER_LIMIT:
        raise HTTPException(413, "Arquivo muito grande (limite 150 MB).")
    if not TRANSFER_LOCK.acquire(blocking=False):
        raise HTTPException(409, "Já existe uma transferência em andamento.")
    try:
        with tempfile.TemporaryDirectory(dir=DATA) as temp:
            staging = Path(temp)
            try:
                with zipfile.ZipFile(io.BytesIO(payload)) as archive:
                    names = archive.namelist()
                    allowed = lambda n: n in ("pdv.sqlite3", "backup_info.json", "establishment_logo.png") or (n.startswith("product_images/") and len(n.split("/")) == 2 and n.split("/")[1] and not n.endswith("/"))
                    if "pdv.sqlite3" not in names or len(names) != len(set(names)) or any(not allowed(n) for n in names):
                        raise ValueError("ZIP inválido: envie um backup gerado pelo próprio PDV.")
                    if sum(info.file_size for info in archive.infolist()) > TRANSFER_LIMIT:
                        raise ValueError("Conteúdo do ZIP excede 150 MB.")
                    for info in archive.infolist():
                        target = staging / info.filename
                        target.parent.mkdir(parents=True, exist_ok=True)
                        with archive.open(info) as source, target.open("wb") as dest:
                            shutil.copyfileobj(source, dest)
            except (zipfile.BadZipFile, OSError, ValueError) as exc:
                raise HTTPException(400, "Não foi possível ler o backup: " + str(exc))
            dbfile = staging / "pdv.sqlite3"
            try:
                check = sqlite3.connect(str(dbfile))
                try:
                    integrity = check.execute("PRAGMA integrity_check").fetchone()[0]
                    tables = {row[0] for row in check.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                    if integrity != "ok" or not {"products", "tabs", "tab_items", "sales", "settings"}.issubset(tables):
                        raise ValueError("Banco de dados inválido ou incompatível.")
                finally:
                    check.close()
            except (sqlite3.DatabaseError, ValueError) as exc:
                raise HTTPException(400, str(exc))
            # Preserva automaticamente o estado atual antes de substituir.
            safety = DATA / ("pdv-antes-importacao-" + datetime.now().strftime("%Y%m%d-%H%M%S") + ".sqlite3")
            old = sqlite3.connect(str(DATA / "pdv.sqlite3"), timeout=30)
            try:
                saved = sqlite3.connect(str(safety))
                try:
                    old.backup(saved)
                finally:
                    saved.close()
            finally:
                old.close()
            # Evita alterar a senha do servidor: ela é configurada por variável de ambiente.
            os.replace(dbfile, DATA / "pdv.sqlite3")
            IMAGES.mkdir(exist_ok=True)
            for photo in (staging / "product_images").glob("*") if (staging / "product_images").exists() else ():
                if photo.is_file():
                    os.replace(photo, IMAGES / photo.name)
            logo = staging / "establishment_logo.png"
            if logo.exists():
                os.replace(logo, DATA / "establishment_logo.png")
            return {"ok": True, "message": "Dados importados. Reinicie o servidor antes de voltar a usar o PDV.", "safety_backup": safety.name}
    finally:
        TRANSFER_LOCK.release()

