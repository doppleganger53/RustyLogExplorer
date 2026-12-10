create table settings (
    key text primary key,
    value text not null
);

create table flying_sites (
    id integer primary key autoincrement,
    library_root text not null,
    name text not null default '',
    notes text not null default '',
    active integer not null default 1,
    center_latitude real not null,
    center_longitude real not null,
    grid_latitude real,
    grid_longitude real,
    created_at text not null default current_timestamp,
    updated_at text not null default current_timestamp
);
