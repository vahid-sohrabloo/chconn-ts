// Command fixtures writes the Go chconn v3.2.0 interop fixtures for chconn-ts.
//
// Run from this directory: go run .
// It writes ../../testdata/native/*.native + *.json, ../../testdata/frames/lz4.bin + lz4.json
// and ../../testdata/cityhash.json. The text rules for the JSON values are in README.md.
package main

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"math/big"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/go-faster/city"
	"github.com/pierrec/lz4/v4"
	"github.com/vahid-sohrabloo/chconn/v3/column"
	"github.com/vahid-sohrabloo/chconn/v3/format"
	"github.com/vahid-sohrabloo/chconn/v3/types"
)

const out = "../../testdata"

func main() {
	numeric()
	wideDecimal()
	strings_()
	dateTime()
	uuidIPEnum()
	composite()
	lowCardinality()
	multiBlock()
	lcAllNull()
	frames()
	cityHash()
}

// ---- fixture plumbing ----

type fcol struct {
	core   column.ColumnCore
	Name   string   `json:"name"`
	Type   string   `json:"type"`
	Values []string `json:"values"`
}

type fixture struct {
	BlockRows []int   `json:"blockRows"`
	Columns   []*fcol `json:"columns"`
	native    bytes.Buffer
	w         *format.NativeWriter
}

func newFixture() *fixture {
	f := &fixture{BlockRows: []int{}}
	f.w = format.NewNativeWriter(&f.native)
	return f
}

func (f *fixture) col(core column.ColumnCore, name, typ string) *fcol {
	core.SetName([]byte(name))
	core.SetType([]byte(typ))
	c := &fcol{core: core, Name: name, Type: typ, Values: []string{}}
	f.Columns = append(f.Columns, c)
	return c
}

func (c *fcol) text(s string) { c.Values = append(c.Values, s) }

// block writes the appended rows as one block and resets the columns.
func (f *fixture) block() {
	cores := make([]column.ColumnCore, len(f.Columns))
	for i, c := range f.Columns {
		cores[i] = c.core
	}
	check(f.w.WriteBlock(cores...))
	f.BlockRows = append(f.BlockRows, cores[0].NumRow())
	for _, c := range cores {
		c.Reset()
	}
}

func (f *fixture) save(name string) {
	writeFile(filepath.Join(out, "native", name+".native"), f.native.Bytes())
	writeJSON(filepath.Join(out, "native", name+".json"), f)
}

// ---- text forms (see README.md) ----

// jsNumber formats like ECMAScript Number.prototype.toString (shortest round-trip digits).
func jsNumber(v float64) string {
	switch {
	case math.IsNaN(v):
		return "NaN"
	case math.IsInf(v, 1):
		return "Infinity"
	case math.IsInf(v, -1):
		return "-Infinity"
	case v == 0:
		return "0"
	}
	sign := ""
	if v < 0 {
		sign, v = "-", -v
	}
	s := strconv.FormatFloat(v, 'e', -1, 64)
	mant, expStr, _ := strings.Cut(s, "e")
	digits := strings.Replace(mant, ".", "", 1)
	e, _ := strconv.Atoi(expStr)
	n, k := e+1, len(digits)
	switch {
	case k <= n && n <= 21:
		return sign + digits + strings.Repeat("0", n-k)
	case 0 < n && n <= 21:
		return sign + digits[:n] + "." + digits[n:]
	case -6 < n && n <= 0:
		return sign + "0." + strings.Repeat("0", -n) + digits
	}
	m := digits[:1]
	if k > 1 {
		m += "." + digits[1:]
	}
	es := strconv.Itoa(n - 1)
	if n-1 >= 0 {
		es = "+" + es
	}
	return sign + m + "e" + es
}

func decimalText(raw *big.Int, scale int) string {
	neg := raw.Sign() < 0
	digits := new(big.Int).Abs(raw).String()
	sign := ""
	if neg {
		sign = "-"
	}
	if scale == 0 {
		return sign + digits
	}
	for len(digits) < scale+1 {
		digits = "0" + digits
	}
	cut := len(digits) - scale
	return sign + digits[:cut] + "." + digits[cut:]
}

func dateText(t time.Time) string     { return t.UTC().Format("2006-01-02") }
func dateTimeText(t time.Time) string { return t.UTC().Format("2006-01-02 15:04:05") }

// dateTime64Text formats raw ticks of 10^-p seconds.
func dateTime64Text(ticks int64, p int) string {
	scale := int64(math.Pow10(p))
	sec := ticks / scale
	frac := ticks % scale
	if frac < 0 {
		sec--
		frac += scale
	}
	s := dateTimeText(time.Unix(sec, 0))
	if p == 0 {
		return s
	}
	return fmt.Sprintf("%s.%0*d", s, p, frac)
}

// jsonText encodes a composite value: leaves are text-form strings, nulls are null.
func jsonText(v any) string {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	check(enc.Encode(v))
	return strings.TrimSuffix(b.String(), "\n")
}

const null = `\N`

// ---- fixtures ----

func ints[T int8 | int16 | int32 | int64](f *fixture, name, typ string, vals ...T) {
	core := column.New[T]()
	c := f.col(core, name, typ)
	for _, v := range vals {
		core.Append(v)
		c.text(strconv.FormatInt(int64(v), 10))
	}
}

func uints[T uint8 | uint16 | uint32 | uint64](f *fixture, name, typ string, vals ...T) {
	core := column.New[T]()
	c := f.col(core, name, typ)
	for _, v := range vals {
		core.Append(v)
		c.text(strconv.FormatUint(uint64(v), 10))
	}
}

func numeric() {
	f := newFixture()
	ints[int8](f, "i8", "Int8", math.MinInt8, -1, 0, 1, 42, math.MaxInt8)
	ints[int16](f, "i16", "Int16", math.MinInt16, -1, 0, 1, 1234, math.MaxInt16)
	ints[int32](f, "i32", "Int32", math.MinInt32, -1, 0, 1, 123456789, math.MaxInt32)
	ints[int64](f, "i64", "Int64", math.MinInt64, -1, 0, 1, 1<<53+1, math.MaxInt64)
	uints[uint8](f, "u8", "UInt8", 0, 1, 127, 128, 200, math.MaxUint8)
	uints[uint16](f, "u16", "UInt16", 0, 1, 255, 256, 40000, math.MaxUint16)
	uints[uint32](f, "u32", "UInt32", 0, 1, 65535, 65536, 3000000000, math.MaxUint32)
	uints[uint64](f, "u64", "UInt64", 0, 1, 1<<32, 1<<53+1, 1<<63, math.MaxUint64)

	f32 := column.New[float32]()
	c := f.col(f32, "f32", "Float32")
	for _, v := range []float32{0, -1.5, 0.1, math.MaxFloat32, float32(math.Inf(1)), math.Float32frombits(0x7fc00000)} {
		f32.Append(v)
		c.text(jsNumber(float64(v))) // Float32 is printed as its exact float64 value
	}
	f64 := column.New[float64]()
	c = f.col(f64, "f64", "Float64")
	for _, v := range []float64{math.Copysign(0, -1), 0.1, 1e21, -1.5e-7, 123456.789, math.Inf(-1)} {
		f64.Append(v)
		c.text(jsNumber(v))
	}
	b := column.New[bool]()
	c = f.col(b, "b", "Bool")
	for _, v := range []bool{true, false, true, true, false, false} {
		b.Append(v)
		c.text(strconv.FormatBool(v))
	}
	f.block()
	f.save("numeric")
}

func bigs(ss ...string) []*big.Int {
	out := make([]*big.Int, len(ss))
	for i, s := range ss {
		v, ok := new(big.Int).SetString(s, 10)
		if !ok {
			log.Fatalf("bad big %q", s)
		}
		out[i] = v
	}
	return out
}

func wide[T column.BaseType](f *fixture, name, typ string, conv func(*big.Int) T, text func(*big.Int) string, vals []*big.Int) {
	core := column.New[T]()
	c := f.col(core, name, typ)
	for _, v := range vals {
		core.Append(conv(v))
		c.text(text(v))
	}
}

func wideDecimal() {
	f := newFixture()
	str := func(v *big.Int) string { return v.String() }
	wide(f, "i128", "Int128", types.Int128FromBig, str, bigs(
		"-170141183460469231731687303715884105728", "-1", "0", "18446744073709551616", "170141183460469231731687303715884105727"))
	wide(f, "u128", "UInt128", types.Uint128FromBig, str, bigs(
		"0", "1", "18446744073709551615", "18446744073709551616", "340282366920938463463374607431768211455"))
	wide(f, "i256", "Int256", types.Int256FromBig, str, bigs(
		"-57896044618658097711785492504343953926634992332820282019728792003956564819968", "-1", "0",
		"340282366920938463463374607431768211456",
		"57896044618658097711785492504343953926634992332820282019728792003956564819967"))
	wide(f, "u256", "UInt256", types.Uint256FromBig, str, bigs(
		"0", "1", "340282366920938463463374607431768211455", "340282366920938463463374607431768211456",
		"115792089237316195423570985008687907853269984665640564039457584007913129639935"))

	dec := func(scale int) func(*big.Int) string {
		return func(v *big.Int) string { return decimalText(v, scale) }
	}
	wide(f, "d32", "Decimal(9, 2)", func(v *big.Int) types.Decimal32 { return types.Decimal32(v.Int64()) }, dec(2),
		bigs("-999999999", "-5", "0", "150", "999999999"))
	wide(f, "d64", "Decimal(18, 4)", func(v *big.Int) types.Decimal64 { return types.Decimal64(v.Int64()) }, dec(4),
		bigs("-999999999999999999", "-1", "0", "12345678", "999999999999999999"))
	wide(f, "d128", "Decimal(38, 10)", func(v *big.Int) types.Decimal128 { return types.Decimal128(types.Int128FromBig(v)) }, dec(10),
		bigs("-99999999999999999999999999999999999999", "-10000000000", "0", "31415926535", "99999999999999999999999999999999999999"))
	wide(f, "d256", "Decimal(76, 20)", func(v *big.Int) types.Decimal256 { return types.Decimal256(types.Int256FromBig(v)) }, dec(20),
		bigs("-9999999999999999999999999999999999999999999999999999999999999999999999999999", "-1", "0",
			"100000000000000000000", "9999999999999999999999999999999999999999999999999999999999999999999999999999"))
	wide(f, "d0", "Decimal(5, 0)", func(v *big.Int) types.Decimal32 { return types.Decimal32(v.Int64()) }, dec(0),
		bigs("-99999", "-1", "0", "7", "99999"))
	f.block()
	f.save("wide_decimal")
}

func strings_() {
	f := newFixture()
	s := column.NewString()
	c := f.col(s, "s", "String")
	for _, v := range []string{"", "hello", "héllo 世界", "a\x00b\n\"q\"", "😀", strings.Repeat("x", 300)} {
		s.Append(v)
		c.text(v)
	}
	fixed := func(name string, n int, vals ...[]byte) {
		col := column.NewFixedString(n)
		c := f.col(col, name, fmt.Sprintf("FixedString(%d)", n))
		for _, v := range vals {
			col.AppendBytes(v)
			padded := make([]byte, n)
			copy(padded, v)
			c.text(hex.EncodeToString(padded))
		}
	}
	fixed("fs4", 4, []byte{}, []byte("ab"), []byte("abcd"), []byte{0xff, 0, 1, 2}, []byte{0, 0, 0, 0}, []byte("zz"))
	fixed("fs1", 1, []byte{0}, []byte("a"), []byte{0x80}, []byte{0xff}, []byte("z"), []byte{})
	f.block()
	f.save("string_fixedstring")
}

func utc(s string) time.Time {
	for _, layout := range []string{"2006-01-02 15:04:05.999999999", "2006-01-02"} {
		if t, err := time.ParseInLocation(layout, s, time.UTC); err == nil {
			return t
		}
	}
	log.Fatalf("bad time %q", s)
	return time.Time{}
}

func dateTime() {
	f := newFixture()
	dates := func(name, typ string, core interface{ Append(time.Time) }, cc column.ColumnCore, vals ...string) {
		c := f.col(cc, name, typ)
		for _, v := range vals {
			core.Append(utc(v))
			c.text(dateText(utc(v)))
		}
	}
	d := column.NewDate[types.Date]()
	dates("d", "Date", d, d, "1970-01-01", "2024-01-02", "2000-02-29", "2149-06-06")
	d32 := column.NewDate[types.Date32]()
	dates("d32", "Date32", d32, d32, "1900-01-01", "1969-12-31", "2024-01-02", "2299-12-31")

	dt := column.NewDate[types.DateTime]().SetLocation(time.UTC)
	c := f.col(dt, "dt", "DateTime('UTC')")
	for _, v := range []string{"1970-01-01 00:00:00", "2024-01-02 03:04:05", "2038-01-19 03:14:08", "2106-02-07 06:28:15"} {
		dt.Append(utc(v))
		c.text(dateTimeText(utc(v)))
	}
	for _, p := range []int{0, 3, 6, 9} {
		col := column.NewDate[types.DateTime64]().SetPrecision(p).SetLocation(time.UTC)
		c := f.col(col, fmt.Sprintf("dt64_%d", p), fmt.Sprintf("DateTime64(%d, 'UTC')", p))
		for _, v := range []string{"1969-12-31 23:59:59.123456789", "1970-01-01 00:00:00", "2024-01-02 03:04:05.987654321", "2262-04-11 23:47:16"} {
			t := utc(v)
			col.Append(t)
			// The text is of the ticks chconn writes (its conversion truncates toward zero).
			c.text(dateTime64Text(int64(types.TimeToDateTime64(t, p)), p))
		}
	}
	f.block()
	f.save("datetime")
}

func uuidIPEnum() {
	f := newFixture()
	u := column.New[types.UUID]()
	c := f.col(u, "uuid", "UUID")
	for _, v := range []string{"00000000-0000-0000-0000-000000000000", "123e4567-e89b-12d3-a456-426614174000",
		"0102030405060708090a0b0c0d0e0f10", "ffffffff-ffff-ffff-ffff-ffffffffffff"} {
		raw, err := hex.DecodeString(strings.ReplaceAll(v, "-", ""))
		check(err)
		u.Append(types.UUIDFromBigEndian([16]byte(raw)))
		h := hex.EncodeToString(raw)
		c.text(h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:32])
	}
	v4 := column.New[types.IPv4]()
	c = f.col(v4, "ip4", "IPv4")
	for _, v := range []string{"0.0.0.0", "1.2.3.4", "192.168.0.255", "255.255.255.255"} {
		a := netip.MustParseAddr(v)
		v4.Append(types.IPv4FromAddr(a))
		c.text(a.String())
	}
	v6 := column.New[types.IPv6]()
	c = f.col(v6, "ip6", "IPv6")
	for _, v := range []string{"::", "2001:db8::ff00:42:8329", "::ffff:1.2.3.4", "fe80:0:0:1::1"} {
		a := netip.MustParseAddr(v)
		v6.Append(types.IPv6FromAddr(a))
		c.text(a.String()) // RFC 5952
	}
	e8 := column.New[int8]()
	c = f.col(e8, "e8", "Enum8('a' = 1, 'b' = -2, 'c d' = 127)")
	names8 := map[int8]string{1: "a", -2: "b", 127: "c d"}
	for _, v := range []int8{1, -2, 127, 1} {
		e8.Append(v)
		c.text(names8[v])
	}
	e16 := column.New[int16]()
	c = f.col(e16, "e16", "Enum16('x' = -1000, 'y' = 1000)")
	names16 := map[int16]string{-1000: "x", 1000: "y"}
	for _, v := range []int16{1000, -1000, -1000, 1000} {
		e16.Append(v)
		c.text(names16[v])
	}
	f.block()
	f.save("uuid_ip_enum")
}

func ptr[T any](v T) *T { return &v }

// strs turns *string into JSON leaves (nil → null).
func strs(vs []*string) []any {
	out := make([]any, len(vs))
	for i, v := range vs {
		if v != nil {
			out[i] = *v
		}
	}
	return out
}

func composite() {
	f := newFixture()
	nu := column.New[uint64]().Nullable()
	c := f.col(nu, "n_u64", "Nullable(UInt64)")
	for _, v := range []*uint64{nil, ptr[uint64](0), ptr[uint64](math.MaxUint64), nil} {
		nu.AppendP(v)
		if v == nil {
			c.text(null)
		} else {
			c.text(strconv.FormatUint(*v, 10))
		}
	}
	ns := column.NewString().Nullable()
	c = f.col(ns, "n_str", "Nullable(String)")
	for _, v := range []*string{ptr("a"), nil, ptr(""), ptr(`\N`)} {
		ns.AppendP(v)
		if v == nil {
			c.text(null)
		} else {
			c.text(*v)
		}
	}
	au8 := column.New[uint8]().Array()
	c = f.col(au8, "a_u8", "Array(UInt8)")
	for _, v := range [][]uint8{{}, {1}, {2, 3, 255}, {}} {
		au8.Append(v)
		leaves := make([]any, len(v))
		for i, x := range v {
			leaves[i] = strconv.Itoa(int(x))
		}
		c.text(jsonText(leaves))
	}
	ans := column.NewString().Nullable().Array()
	c = f.col(ans, "a_n_str", "Array(Nullable(String))")
	for _, v := range [][]*string{{nil}, {}, {ptr("x"), nil, ptr("yz")}, {ptr("")}} {
		ans.AppendP(v)
		c.text(jsonText(strs(v)))
	}
	aas := column.NewString().Array().Array()
	c = f.col(aas, "a_a_str", "Array(Array(String))")
	for _, v := range [][][]string{{}, {{}}, {{"a"}, {"b", "c"}}, {{}, {"d"}}} {
		aas.Append(v)
		outer := make([]any, len(v))
		for i, inner := range v {
			leaves := make([]any, len(inner))
			for j, s := range inner {
				leaves[j] = s
			}
			outer[i] = leaves
		}
		c.text(jsonText(outer))
	}
	// Maps are filled through the key/value columns so the wire order is fixed.
	type kv struct {
		k string
		v uint64
	}
	m := column.NewMap[string, uint64](column.NewString(), column.New[uint64]())
	c = f.col(m, "m", "Map(String, UInt64)")
	for _, row := range [][]kv{{}, {{"a", 1}}, {{"z", 0}, {"b", math.MaxUint64}}, {{"k", 7}}} {
		m.AppendLen(len(row))
		pairs := make([]any, len(row))
		for i, p := range row {
			m.KeyColumn().(*column.String).Append(p.k)
			m.ValueColumn().(*column.Base[uint64]).Append(p.v)
			pairs[i] = []any{p.k, strconv.FormatUint(p.v, 10)}
		}
		c.text(jsonText(pairs))
	}
	ts, tu := column.NewString(), column.New[uint8]()
	c = f.col(column.NewTuple(ts, tu), "t", "Tuple(String, UInt8)")
	for i, s := range []string{"", "a", "bc", "def"} {
		ts.Append(s)
		tu.Append(uint8(i * 50))
		c.text(jsonText([]any{s, strconv.Itoa(i * 50)}))
	}
	na, nb := column.NewString(), column.New[int32]().Nullable()
	c = f.col(column.NewTuple(na, nb), "tn", "Tuple(a String, b Nullable(Int32))")
	for i, b := range []*int32{nil, ptr[int32](-1), ptr[int32](math.MaxInt32), nil} {
		a := strings.Repeat("q", i)
		na.Append(a)
		nb.AppendP(b)
		if b == nil {
			c.text(jsonText([]any{a, nil}))
		} else {
			c.text(jsonText([]any{a, strconv.Itoa(int(*b))}))
		}
	}
	f.block()
	f.save("composite")
}

func lowCardinality() {
	f := newFixture()
	const rows = 300
	wideLC := column.NewString().LC()
	cw := f.col(wideLC, "lc_wide", "LowCardinality(String)") // 300 keys → UInt16 indices
	narrow := column.NewString().LC()
	cn := f.col(narrow, "lc_narrow", "LowCardinality(String)")
	nullable := column.NewString().LC().Nullable()
	cnull := f.col(nullable, "lc_nullable", "LowCardinality(Nullable(String))")
	nums := column.New[uint32]().LC()
	cnum := f.col(nums, "lc_u32", "LowCardinality(UInt32)")
	nnums := column.New[int64]().LC().Nullable()
	cnnum := f.col(nnums, "lc_n_i64", "LowCardinality(Nullable(Int64))")
	for i := range rows {
		k := fmt.Sprintf("k%03d", (i*7)%rows)
		wideLC.Append(k)
		cw.text(k)

		n := []string{"red", "green", "", "blue"}[i%4]
		narrow.Append(n)
		cn.text(n)

		if i%3 == 0 {
			nullable.AppendNil()
			cnull.text(null)
		} else {
			v := []string{"x", "", "yy"}[i%3]
			nullable.Append(v)
			cnull.text(v)
		}

		u := uint32(i%5) * 1000000000
		nums.Append(u)
		cnum.text(strconv.FormatUint(uint64(u), 10))

		if i%4 == 1 {
			nnums.AppendNil()
			cnnum.text(null)
		} else {
			v := int64(i%3) - 1
			if i%7 == 0 {
				v = math.MinInt64
			}
			nnums.Append(v)
			cnnum.text(strconv.FormatInt(v, 10))
		}
	}
	f.block()
	f.save("low_cardinality")
}

func multiBlock() {
	f := newFixture()
	id := column.New[uint64]()
	cid := f.col(id, "id", "UInt64")
	name := column.NewString()
	cname := f.col(name, "name", "String")
	tags := column.NewString().Nullable().Array()
	ctags := f.col(tags, "tags", "Array(Nullable(String))")
	lc := column.NewString().LC()
	clc := f.col(lc, "kind", "LowCardinality(String)")
	ts := column.NewDate[types.DateTime]().SetLocation(time.UTC)
	cts := f.col(ts, "ts", "DateTime('UTC')")
	next := uint64(0)
	for _, rows := range []int{3, 0, 5} {
		for range rows {
			id.Append(next)
			cid.text(strconv.FormatUint(next, 10))
			s := fmt.Sprintf("row-%d", next)
			name.Append(s)
			cname.text(s)
			var tv []*string
			for j := range next % 3 {
				if j == 1 {
					tv = append(tv, nil)
				} else {
					tv = append(tv, ptr(fmt.Sprintf("t%d", next)))
				}
			}
			tags.AppendP(tv)
			ctags.text(jsonText(strs(tv)))
			k := []string{"a", "b"}[next%2]
			lc.Append(k)
			clc.text(k)
			t := time.Unix(1700000000+int64(next)*3600, 0)
			ts.Append(t)
			cts.text(dateTimeText(t))
			next++
		}
		f.block()
	}
	f.save("multi_block")
}

// lcAllNull writes the block that Go chconn v3.2.0 encodes differently from chconn-ts:
// LowCardinality(Nullable(String)) where every row is null. lc.go writes no keys or indices
// when the dictionary holds only the null placeholder. Kept out of the byte-identical set.
func lcAllNull() {
	f := newFixture()
	col := column.NewString().LC().Nullable()
	c := f.col(col, "lc", "LowCardinality(Nullable(String))")
	for range 3 {
		col.AppendNil()
		c.text(null)
	}
	f.block()
	writeFile(filepath.Join(out, "native", "lc_all_null.go.native"), f.native.Bytes())
	// Record whether Go chconn can read its own output.
	_, err := format.NewNativeReader().ReadBlock(bytes.NewReader(f.native.Bytes()), nil)
	readBack := "ok"
	if err != nil {
		readBack = err.Error()
	}
	writeJSON(filepath.Join(out, "native", "lc_all_null.go.json"), struct {
		*fixture
		GoReadBack string `json:"goReadBack"`
	}{f, readBack})
}

// ---- compressed frames ----

// writeFrame is chconn v3.2.0 internal/readerwriter compressWriter.Flush for CompressLZ4
// (the package is internal, so it cannot be imported): checksum(16) method(1) compressed
// size(4, includes the 9 header bytes) decompressed size(4) payload.
func writeFrame(dst *bytes.Buffer, data []byte) {
	const checksumSize, compressHeaderSize = 16, 9
	const headerSize = checksumSize + compressHeaderSize
	z := make([]byte, lz4.CompressBlockBound(len(data))+headerSize)
	z[16] = 0x82
	var c lz4.Compressor
	n, err := c.CompressBlock(data, z[headerSize:])
	check(err)
	z = z[:n+headerSize]
	binary.LittleEndian.PutUint32(z[17:], uint32(n+compressHeaderSize))
	binary.LittleEndian.PutUint32(z[21:], uint32(len(data)))
	h := city.CH128(z[16:])
	binary.LittleEndian.PutUint64(z[0:8], h.Low)
	binary.LittleEndian.PutUint64(z[8:16], h.High)
	dst.Write(z)
}

func frames() {
	native, err := os.ReadFile(filepath.Join(out, "native", "multi_block.native"))
	check(err)
	text := []byte(strings.Repeat("hello clickhouse native frames ", 64))
	var stream bytes.Buffer
	writeFrame(&stream, native)
	writeFrame(&stream, text)
	payload := append(append([]byte{}, native...), text...)
	writeFile(filepath.Join(out, "frames", "lz4.bin"), stream.Bytes())
	writeJSON(filepath.Join(out, "frames", "lz4.json"), map[string]any{
		"method":       "lz4",
		"frameSizes":   []int{len(native), len(text)},
		"payloadHex":   hex.EncodeToString(payload),
		"payloadBytes": len(payload),
	})
}

// ---- CityHash vectors ----

// splitmix64 returns n bytes: each 64-bit output written little-endian.
func splitmix64(seed uint64, n int) []byte {
	out := make([]byte, n+8)
	s := seed
	for i := 0; i < n; i += 8 {
		s += 0x9e3779b97f4a7c15
		z := s
		z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9
		z = (z ^ (z >> 27)) * 0x94d049bb133111eb
		binary.LittleEndian.PutUint64(out[i:], z^(z>>31))
	}
	return out[:n]
}

func cityHash() {
	const seed = 42
	data := splitmix64(seed, 1<<20)
	type vector struct {
		Length int    `json:"length"`
		Low    string `json:"low"`
		High   string `json:"high"`
	}
	vectors := []vector{}
	lengths := []int{}
	for n := 0; n <= 300; n++ {
		lengths = append(lengths, n)
	}
	lengths = append(lengths, 1<<20)
	for _, n := range lengths {
		h := city.CH128(data[:n])
		vectors = append(vectors, vector{n, fmt.Sprintf("%016x", h.Low), fmt.Sprintf("%016x", h.High)})
	}
	writeJSON(filepath.Join(out, "cityhash.json"), map[string]any{
		"input":   "first `length` bytes of splitmix64(seed) output, each 64-bit word little-endian",
		"prng":    "splitmix64",
		"seed":    seed,
		"vectors": vectors,
	})
}

// ---- io ----

func writeFile(path string, b []byte) {
	check(os.WriteFile(path, b, 0o644))
}

func writeJSON(path string, v any) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	check(enc.Encode(v))
	writeFile(path, b.Bytes())
}

func check(err error) {
	if err != nil {
		log.Fatal(err)
	}
}
