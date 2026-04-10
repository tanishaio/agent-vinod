#!/usr/bin/env python3
"""
Local Business Outreach Agent using LangGraph

Finds local businesses with good Google reviews but no website,
then generates personalized outreach messages offering to build them one.

Usage:
    python agent.py --location "Austin, Texas" --category "restaurant" --min-reviews 20
"""

import os
import time
import json
import re
import openpyxl
from openpyxl.styles import Font, PatternFill, Alignment
from dotenv import load_dotenv
load_dotenv()
from typing import TypedDict, List, Optional
from datetime import datetime

import requests
import googlemaps
from ddgs import DDGS
from langchain_anthropic import ChatAnthropic
from langchain_core.messages import HumanMessage, SystemMessage
from langgraph.graph import StateGraph, END


# ── State definitions ────────────────────────────────────────────────────────

class Business(TypedDict):
    place_id: str
    maps_url: str
    name: str
    address: str
    phone: Optional[str]
    rating: float
    review_count: int
    website: Optional[str]
    facebook: Optional[str]
    instagram: Optional[str]
    twitter: Optional[str]
    email: Optional[str]
    location: Optional[str]
    category: Optional[str]


class OutreachDraft(TypedDict):
    location: str
    category: str
    business_name: str
    address: str
    phone: Optional[str]
    email_subject: str
    email_body: str
    phone_script: str


class AgentState(TypedDict):
    # Inputs
    location: str           # e.g. "Austin, Texas"
    business_category: str  # e.g. "restaurant", "plumber"
    min_reviews: int        # minimum Google review count
    radius_meters: int      # search radius

    # Intermediate data
    all_businesses: List[Business]
    target_businesses: List[Business]   # filtered: no website
    outreach_drafts: List[OutreachDraft]

    # Metadata
    status: str
    output_file: str
    error: Optional[str]


# ── Node: Search businesses ───────────────────────────────────────────────────

def search_businesses(state: AgentState) -> AgentState:
    """Search Google Places (New API) for nearby businesses."""
    print(f"\n[1/5] Searching for '{state['business_category']}' in {state['location']}...")

    api_key = os.environ["GOOGLE_PLACES_API_KEY"]

    # Hardcoded coordinates for Texas (center of state)
    lat_lng = {"lat": 31.9686, "lng": -99.9018}
    print(f"   Using coordinates: {lat_lng['lat']:.4f}, {lat_lng['lng']:.4f}")

    url = "https://places.googleapis.com/v1/places:searchText"
    headers = {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": api_key,
        "X-Goog-FieldMask": "places.id,places.displayName,places.formattedAddress,places.rating,places.userRatingCount,places.websiteUri,places.nationalPhoneNumber",
    }

    raw_results = []
    page_token = None

    while len(raw_results) < 60:
        body = {
            "textQuery": f"{state['business_category']} in {state['location']}",
            "maxResultCount": 20,
        }
        if page_token:
            body["pageToken"] = page_token

        resp = requests.post(url, headers=headers, json=body)
        data = resp.json()

        if not resp.ok:
            error_msg = data.get("error", {}).get("message", resp.text)
            return {**state, "error": f"Places API error: {error_msg}"}

        places = data.get("places", [])
        raw_results.extend(places)
        page_token = data.get("nextPageToken")
        if not page_token:
            break
        time.sleep(2)

    # Pre-filter by review count
    businesses: List[Business] = []
    for place in raw_results:
        review_count = place.get("userRatingCount", 0)
        if review_count < state["min_reviews"]:
            continue
        businesses.append(Business(
            place_id=place["id"],
            maps_url=f"https://www.google.com/maps/search/?api=1&query_place_id={place['id']}&query={requests.utils.quote(place.get('displayName', {}).get('text', ''))}",
            name=place.get("displayName", {}).get("text", ""),
            address=place.get("formattedAddress", ""),
            phone=place.get("nationalPhoneNumber"),
            rating=place.get("rating", 0.0),
            review_count=review_count,
            website=place.get("websiteUri"),
            facebook=None,
            instagram=None,
            twitter=None,
            email=None,
            location=None,
            category=None,
        ))

    print(f"   Found {len(raw_results)} places, {len(businesses)} with >= {state['min_reviews']} reviews")
    return {**state, "all_businesses": businesses, "status": "searched"}


# ── Node: Enrich with Place Details ──────────────────────────────────────────

def enrich_businesses(state: AgentState) -> AgentState:
    """Fetch Place Details (New API) for each business to get website and phone number."""
    total = len(state["all_businesses"])
    print(f"\n[2/5] Fetching place details for {total} businesses...")

    # The new API already returns website and phone in the search response,
    # so this step just passes through the data already collected.
    print(f"   Details already collected during search — skipping extra API calls.")
    return {**state, "status": "enriched"}


# ── Node: Filter — keep only businesses without a website ────────────────────

def filter_no_website(state: AgentState) -> AgentState:
    """Keep only businesses that have no website listed on Google."""
    print(f"\n[3/5] Filtering businesses without a website...")

    targets = [b for b in state["all_businesses"] if not b.get("website")]
    skipped = len(state["all_businesses"]) - len(targets)

    print(f"   {len(targets)} businesses have no website  ({skipped} already have one — skipped)")
    return {**state, "target_businesses": targets, "status": "filtered"}


# ── Node: Enrich with social media & email ───────────────────────────────────

EMAIL_RE = re.compile(r"[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}")
SOCIAL_PATTERNS = {
    "facebook":  re.compile(r"https?://(?:www\.)?facebook\.com/[^\s\"'<>]+"),
    "instagram": re.compile(r"https?://(?:www\.)?instagram\.com/[^\s\"'<>]+"),
    "twitter":   re.compile(r"https?://(?:www\.)?(?:twitter|x)\.com/[^\s\"'<>]+"),
}


def _search_social(name: str, address: str) -> dict:
    """DuckDuckGo search for a business's social media profiles and email."""
    results = {}
    query = f'"{name}" {address} facebook OR instagram OR twitter OR email'
    try:
        with DDGS() as ddgs:
            hits = list(ddgs.text(query, max_results=10))
        combined = " ".join(h.get("href", "") + " " + h.get("body", "") for h in hits)

        for platform, pattern in SOCIAL_PATTERNS.items():
            match = pattern.search(combined)
            if match:
                # Clean trailing punctuation
                results[platform] = match.group(0).rstrip(".,;)")

        email_match = EMAIL_RE.search(combined)
        if email_match:
            results["email"] = email_match.group(0)
    except Exception:
        pass
    return results


def enrich_social(state: AgentState) -> AgentState:
    """Search the web for social media profiles and email for each target business."""
    targets = state["target_businesses"]
    total = len(targets)
    print(f"\n[3.5/5] Finding social media & email for {total} businesses...")

    enriched = []
    for i, biz in enumerate(targets):
        print(f"   [{i + 1}/{total}] {biz['name']}")
        socials = _search_social(biz["name"], biz["address"])
        enriched.append({
            **biz,
            "facebook":  socials.get("facebook"),
            "instagram": socials.get("instagram"),
            "twitter":   socials.get("twitter"),
            "email":     socials.get("email"),
        })
        time.sleep(0.5)  # gentle rate limiting

    return {**state, "target_businesses": enriched}


# ── Node: Generate outreach messages ─────────────────────────────────────────

SYSTEM_PROMPT = """\
You are a professional freelance web developer reaching out to local businesses
that don't yet have a website. Your goal is to offer to build them one.

Tone: friendly, concise, credible. Never pushy.
- Emails must be under 150 words.
- Phone scripts must be under 60 seconds when read aloud (~120 words).
- Personalise each message using the business name, type, and their strong review count
  (social proof that they deserve a great online presence).
"""


def generate_outreach(state: AgentState) -> AgentState:
    """Use Claude to write a personalised email and phone script for each business."""
    targets = state["target_businesses"]
    print(f"\n[4/5] Generating outreach messages for {len(targets)} businesses...")

    if not targets:
        print("   No targets — skipping.")
        return {**state, "outreach_drafts": [], "status": "done"}

    llm = ChatAnthropic(model="claude-sonnet-4-6", temperature=0.7)
    drafts: List[OutreachDraft] = []

    for i, biz in enumerate(targets):
        print(f"   [{i + 1}/{len(targets)}] {biz['name']}")
        prompt = f"""\
Business details:
  Name:         {biz['name']}
  Type:         {state['business_category']}
  Address:      {biz['address']}
  Rating:       {biz['rating']} ★  ({biz['review_count']} reviews)
  Phone:        {biz.get('phone') or 'unknown'}

Generate personalised outreach. Return ONLY valid JSON (no markdown fences) with:
  "email_subject"  – catchy, specific subject line
  "email_body"     – professional email body (<150 words)
  "phone_script"   – word-for-word cold-call script (<120 words)
"""
        try:
            response = llm.invoke([
                SystemMessage(content=SYSTEM_PROMPT),
                HumanMessage(content=prompt),
            ])
            content = response.content.strip()
            # Strip accidental markdown code fences
            if content.startswith("```"):
                content = content.split("```")[1]
                if content.startswith("json"):
                    content = content[4:]
                content = content.strip()

            data = json.loads(content)
            drafts.append(OutreachDraft(
                location=state["location"],
                category=state["business_category"],
                business_name=biz["name"],
                address=biz["address"],
                phone=biz.get("phone"),
                email_subject=data.get("email_subject", ""),
                email_body=data.get("email_body", ""),
                phone_script=data.get("phone_script", ""),
            ))
        except Exception as e:
            print(f"   Warning: could not generate outreach for '{biz['name']}': {e}")

    return {**state, "outreach_drafts": drafts, "status": "done"}


# ── Node: Save results to Excel ──────────────────────────────────────────────

def save_results(state: AgentState) -> AgentState:
    """No-op — saving is handled in main() after all runs complete."""
    return state


def save_to_excel(all_businesses: List[Business], all_drafts: List[OutreachDraft], label: str) -> str:
    """Save all accumulated results across runs into a single Excel file."""
    data_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
    os.makedirs(data_dir, exist_ok=True)

    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    output_file = os.path.join(data_dir, f"outreach_{label}_{ts}.xlsx")

    wb = openpyxl.Workbook()

    header_fill = PatternFill("solid", fgColor="4472C4")
    header_font = Font(bold=True, color="FFFFFF")
    link_font   = Font(color="0563C1", underline="single")

    # ── Sheet 1: Target Businesses ──
    ws_biz = wb.active
    ws_biz.title = "Target Businesses"
    biz_headers = ["Location", "Category", "Name", "Address", "Phone", "Rating", "Reviews", "Email", "Facebook", "Instagram", "Twitter", "Google Maps"]
    ws_biz.append(biz_headers)
    for cell in ws_biz[1]:
        cell.fill = header_fill
        cell.font = header_font

    for row_idx, biz in enumerate(all_businesses, start=2):
        ws_biz.append([
            biz.get("location", ""),
            biz.get("category", ""),
            biz["name"],
            biz["address"],
            biz.get("phone") or "",
            biz["rating"],
            biz["review_count"],
            biz.get("email") or "",
            biz.get("facebook") or "",
            biz.get("instagram") or "",
            biz.get("twitter") or "",
            "",
        ])
        for col_idx, url_key in [(9, "facebook"), (10, "instagram"), (11, "twitter"), (12, "maps_url")]:
            url = biz.get(url_key)
            if url:
                cell = ws_biz.cell(row=row_idx, column=col_idx)
                cell.hyperlink = url
                cell.value = "Open in Maps" if col_idx == 12 else url
                cell.font = link_font

    for i, width in enumerate([20, 15, 30, 35, 18, 10, 10, 30, 40, 40, 35, 15], 1):
        ws_biz.column_dimensions[openpyxl.utils.get_column_letter(i)].width = width

    # ── Sheet 2: Outreach Messages ──
    ws_out = wb.create_sheet("Outreach Messages")
    out_headers = ["Location", "Category", "Business Name", "Address", "Phone", "Email Subject", "Email Body", "Phone Script"]
    ws_out.append(out_headers)
    for cell in ws_out[1]:
        cell.fill = header_fill
        cell.font = header_font

    for draft in all_drafts:
        ws_out.append([
            draft["location"],
            draft["category"],
            draft["business_name"],
            draft["address"],
            draft.get("phone") or "",
            draft["email_subject"],
            draft["email_body"],
            draft["phone_script"],
        ])

    for row in ws_out.iter_rows(min_row=2):
        for cell in row[5:]:
            cell.alignment = Alignment(wrap_text=True)

    for i, width in enumerate([20, 15, 30, 35, 18, 40, 60, 60], 1):
        ws_out.column_dimensions[openpyxl.utils.get_column_letter(i)].width = width

    wb.save(output_file)
    return output_file


# ── Routing helper ────────────────────────────────────────────────────────────

def route_after_search(state: AgentState) -> str:
    return "error" if state.get("error") else "continue"


# ── Build the graph ───────────────────────────────────────────────────────────

def build_graph():
    g = StateGraph(AgentState)

    g.add_node("search_businesses", search_businesses)
    g.add_node("enrich_businesses", enrich_businesses)
    g.add_node("filter_no_website", filter_no_website)
    g.add_node("enrich_social", enrich_social)
    g.add_node("generate_outreach", generate_outreach)
    g.add_node("save_results", save_results)

    g.set_entry_point("search_businesses")

    g.add_conditional_edges(
        "search_businesses",
        route_after_search,
        {"continue": "enrich_businesses", "error": END},
    )
    g.add_edge("enrich_businesses", "filter_no_website")
    g.add_edge("filter_no_website", "enrich_social")
    g.add_edge("enrich_social", "generate_outreach")
    g.add_edge("generate_outreach", "save_results")
    g.add_edge("save_results", END)

    return g.compile()


# ── CLI entry point ───────────────────────────────────────────────────────────

def main():
    import argparse

    parser = argparse.ArgumentParser(
        description="Find local businesses without websites and generate outreach messages."
    )
    parser.add_argument("--location", required=True, nargs="+",
                        help="One or more cities, e.g. --location 'Austin, Texas' 'Houston, Texas'")
    parser.add_argument("--category", required=True, nargs="+",
                        help="One or more business types, e.g. --category plumber 'hair salon'")
    parser.add_argument("--min-reviews", type=int, default=10,
                        help="Minimum Google review count to include (default: 10)")
    parser.add_argument("--radius", type=int, default=5000,
                        help="Search radius in metres (default: 5000)")
    args = parser.parse_args()

    missing = [k for k in ("GOOGLE_PLACES_API_KEY", "ANTHROPIC_API_KEY") if not os.environ.get(k)]
    if missing:
        for key in missing:
            print(f"Error: environment variable {key} is not set")
        raise SystemExit(1)

    combinations = [(loc, cat) for loc in args.location for cat in args.category]
    total_runs = len(combinations)

    print("Local Business Outreach Agent")
    print("=" * 40)
    print(f"Locations  : {', '.join(args.location)}")
    print(f"Categories : {', '.join(args.category)}")
    print(f"Runs       : {total_runs}")
    print(f"Min reviews: {args.min_reviews}")

    graph = build_graph()
    all_businesses: List[Business] = []
    all_drafts: List[OutreachDraft] = []

    for run_idx, (location, category) in enumerate(combinations, 1):
        print(f"\n{'='*40}")
        print(f"Run {run_idx}/{total_runs}: {category} in {location}")
        print(f"{'='*40}")

        initial_state = AgentState(
            location=location,
            business_category=category,
            min_reviews=args.min_reviews,
            radius_meters=args.radius,
            all_businesses=[],
            target_businesses=[],
            outreach_drafts=[],
            status="starting",
            output_file="",
            error=None,
        )

        final = graph.invoke(initial_state)

        if final.get("error"):
            print(f"\n  Skipped — error: {final['error']}")
            continue

        # Stamp each business with its location and category before accumulating
        for biz in final["target_businesses"]:
            biz["location"] = location
            biz["category"] = category

        all_businesses.extend(final["target_businesses"])
        all_drafts.extend(final["outreach_drafts"])
        print(f"  Businesses without a website : {len(final['target_businesses'])}")
        print(f"  Outreach messages generated  : {len(final['outreach_drafts'])}")

    print(f"\n{'='*40}")
    print(f"All runs complete — saving combined Excel...")

    label = re.sub(r"[^\w]+", "_", args.location[0]).strip("_") if len(args.location) == 1 else "multi_location"
    output_file = save_to_excel(all_businesses, all_drafts, label)

    print(f"  Total businesses : {len(all_businesses)}")
    print(f"  Total outreach   : {len(all_drafts)}")
    print(f"  File             : {output_file}")


if __name__ == "__main__":
    main()
