-- What the dashboard's deck shows of a scan: for each of its first 18 findings by severity, the
-- severity, who found it and the vendor. Nothing that says where a finding is or what it says: the
-- database refuses any other field.
alter table public.reports
  add column cards jsonb not null default '[]'::jsonb
  constraint reports_cards_shape check (
    case when jsonb_typeof(cards) = 'array' then
      jsonb_array_length(cards) <= 18
      and pg_column_size(cards) < 4000
      and not jsonb_path_exists(cards, 'strict $[*] ? (@.type() != "object")')
      and not jsonb_path_exists(cards, '$[*].keyvalue() ? (@.key != "s" && @.key != "o" && @.key != "v")')
      and not jsonb_path_exists(cards, 'strict $[*] ? (@.s.type() != "string" || @.o.type() != "string" || @.v.type() != "string")')
      and not jsonb_path_exists(cards, '$[*] ? (!(@.s == "high" || @.s == "medium" || @.s == "low") || !(@.o == "rule" || @.o == "model" || @.o == "entropy") || !(@.v like_regex "^.{1,40}$" flag "s"))')
    else false end
  );
