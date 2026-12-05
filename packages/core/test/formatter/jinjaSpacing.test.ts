import { describe, expect, it } from 'vitest';
import { formatJinjaSpacingInScalar } from '../../src/formatter/jinjaSpacing.js';

describe('formatJinjaSpacingInScalar', () => {
  it('preserves outer YAML scalar delimiters verbatim across single, double, and plain scalars', () => {
    expect(formatJinjaSpacingInScalar("'{{var|upper}}'")).toBe("'{{ var | upper }}'");
    expect(formatJinjaSpacingInScalar('"{{var|upper}}"')).toBe('"{{ var | upper }}"');
    expect(formatJinjaSpacingInScalar('prefix {{var|upper}} suffix')).toBe(
      'prefix {{ var | upper }} suffix',
    );
    expect(formatJinjaSpacingInScalar('plain text without jinja')).toBe('plain text without jinja');
    expect(formatJinjaSpacingInScalar('')).toBe('');
    expect(formatJinjaSpacingInScalar('""')).toBe('""');
    expect(formatJinjaSpacingInScalar("''")).toBe("''");
  });

  it('normalizes delimiter spacing and whitespace control modifiers symmetrically', () => {
    expect(formatJinjaSpacingInScalar('{{x}}')).toBe('{{ x }}');
    expect(formatJinjaSpacingInScalar('{{   x   }}')).toBe('{{ x }}');
    expect(formatJinjaSpacingInScalar('{{-x-}}')).toBe('{{- x -}}');
    expect(formatJinjaSpacingInScalar('{{- x}}')).toBe('{{- x }}');
    expect(formatJinjaSpacingInScalar('{{x -}}')).toBe('{{ x -}}');
    expect(formatJinjaSpacingInScalar('{{- var -}} {{-var-}} {{- var}} {{var -}}')).toBe(
      '{{- var -}} {{- var -}} {{- var }} {{ var -}}',
    );
    expect(formatJinjaSpacingInScalar('{{}}')).toBe('{{}}');
    expect(formatJinjaSpacingInScalar('{%%}')).toBe('{%%}');
    expect(formatJinjaSpacingInScalar('{{- -}}')).toBe('{{- -}}');
  });

  it('normalizes statement tag delimiters and internal expressions symmetrically', () => {
    expect(formatJinjaSpacingInScalar('{% if a==b %}eq{% endif %}')).toBe(
      '{% if a == b %}eq{% endif %}',
    );
    expect(formatJinjaSpacingInScalar('{%if a==b%}eq{%endif%}')).toBe(
      '{% if a == b %}eq{% endif %}',
    );
    expect(formatJinjaSpacingInScalar('{%-if x-%}yes{%-endif-%}')).toBe(
      '{%- if x -%}yes{%- endif -%}',
    );
    expect(formatJinjaSpacingInScalar('{%for i in items%}{{i}}{%endfor%}')).toBe(
      '{% for i in items %}{{ i }}{% endfor %}',
    );
    expect(formatJinjaSpacingInScalar('{%set x=1%}')).toBe('{% set x = 1 %}');
    expect(formatJinjaSpacingInScalar('{%set a,b=1,2%}')).toBe('{% set a, b = 1, 2 %}');
    expect(formatJinjaSpacingInScalar('{%+ if x %}ok{% endif %}')).toBe('{%+ if x %}ok{% endif %}');
  });

  it('spaces binary operators while keeping unary minus and scientific notation tight', () => {
    expect(formatJinjaSpacingInScalar('{{a+b}}')).toBe('{{ a + b }}');
    expect(formatJinjaSpacingInScalar('{{a-b}}')).toBe('{{ a - b }}');
    expect(formatJinjaSpacingInScalar('{{a*b}}')).toBe('{{ a * b }}');
    expect(formatJinjaSpacingInScalar('{{a/b}}')).toBe('{{ a / b }}');
    expect(formatJinjaSpacingInScalar('{{a//b}}')).toBe('{{ a // b }}');
    expect(formatJinjaSpacingInScalar('{{a%b}}')).toBe('{{ a % b }}');
    expect(formatJinjaSpacingInScalar('{{a**b}}')).toBe('{{ a ** b }}');
    expect(formatJinjaSpacingInScalar('{{a==b}} {{a!=b}} {{a>=b}} {{a<=b}} {{a<b}} {{a>b}}')).toBe(
      '{{ a == b }} {{ a != b }} {{ a >= b }} {{ a <= b }} {{ a < b }} {{ a > b }}',
    );
    expect(
      formatJinjaSpacingInScalar('{{a and b}} {{a or b}} {{a in items}} {{a is defined}}'),
    ).toBe('{{ a and b }} {{ a or b }} {{ a in items }} {{ a is defined }}');
    expect(formatJinjaSpacingInScalar('{{ not (a and b) }}')).toBe('{{ not (a and b) }}');
    expect(formatJinjaSpacingInScalar('{{ -1 }} {{ -x }} {{ (-1) }} {{ arr[-1] }}')).toBe(
      '{{ -1 }} {{ -x }} {{ (-1) }} {{ arr[-1] }}',
    );
    expect(formatJinjaSpacingInScalar('{{1e-5+2.5e+3}}')).toBe('{{ 1e-5 + 2.5e+3 }}');
    expect(formatJinjaSpacingInScalar('{{a+-b}} {{a--b}}')).toBe('{{ a + -b }} {{ a - -b }}');
    expect(formatJinjaSpacingInScalar('{{-1}}')).toBe('{{- 1 }}');
    expect(formatJinjaSpacingInScalar('{{- -1 -}}')).toBe('{{- -1 -}}');
  });

  it('handles dotted access, indexing, slicing, function calls, kwargs, and dict literals', () => {
    expect(formatJinjaSpacingInScalar("{{ a . b . c }} {{ arr [ 0 ] }} {{ d [ 'k' ] }}")).toBe(
      "{{ a.b.c }} {{ arr[0] }} {{ d['k'] }}",
    );
    expect(formatJinjaSpacingInScalar('{{ arr[ 1 : 3 ] }} {{ arr[ : -1 ] }}')).toBe(
      '{{ arr[1:3] }} {{ arr[:-1] }}',
    );
    expect(formatJinjaSpacingInScalar('{{ var|default(true,boolean=true)|upper }}')).toBe(
      '{{ var | default(true, boolean=true) | upper }}',
    );
    expect(formatJinjaSpacingInScalar('{{ fn( a , b = 1 + 2 ) }}')).toBe('{{ fn(a, b=1 + 2) }}');
    expect(formatJinjaSpacingInScalar("{{{'k':'v'}}}")).toBe("{{ {'k': 'v'} }}");
    expect(formatJinjaSpacingInScalar("{{ {'a':1,'b':{'c':2}} }}")).toBe(
      "{{ {'a': 1, 'b': {'c': 2}} }}",
    );
    expect(formatJinjaSpacingInScalar("{{ {'k': -1} }}")).toBe("{{ {'k': -1} }}");
    expect(formatJinjaSpacingInScalar('{{ fn(*args, **kwargs) }} {{ {**a, **b} }}')).toBe(
      '{{ fn(*args, **kwargs) }} {{ {**a, **b} }}',
    );
  });

  it('preserves string literals verbatim including YAML-escaped quotes and operators inside quotes', () => {
    expect(
      formatJinjaSpacingInScalar(
        '"{{var|upper}} {{var|default(\'a|b\')}} {{var|default(\\"a|b\\")}}"',
      ),
    ).toBe('"{{ var | upper }} {{ var | default(\'a|b\') }} {{ var | default(\\"a|b\\") }}"');
    expect(formatJinjaSpacingInScalar("'{{var|default(''a|b'')}}'")).toBe(
      "'{{ var | default(''a|b'') }}'",
    );
    expect(formatJinjaSpacingInScalar('{{ var | regex_replace("^a$", "\\\\1") }}')).toBe(
      '{{ var | regex_replace("^a$", "\\\\1") }}',
    );
  });

  it('skips {% raw %}...{% endraw %}, {# ... #} comments, multiline blocks, and unclosed blocks verbatim', () => {
    expect(
      formatJinjaSpacingInScalar(
        '{% raw %}{{no_touch}}{% endraw %} {%raw%}{{no_touch}}{%endraw%} {#jinja comment#}',
      ),
    ).toBe('{% raw %}{{no_touch}}{% endraw %} {%raw%}{{no_touch}}{%endraw%} {#jinja comment#}');
    expect(formatJinjaSpacingInScalar('{%- raw -%}{{a+b}}{%- endraw -%} {{c+d}}')).toBe(
      '{%- raw -%}{{a+b}}{%- endraw -%} {{ c + d }}',
    );
    expect(formatJinjaSpacingInScalar('{{ a +\n b }} {{c+d}}')).toBe('{{ a +\n b }} {{ c + d }}');
    expect(formatJinjaSpacingInScalar('{{ a +\r\n b }}')).toBe('{{ a +\r\n b }}');
    expect(formatJinjaSpacingInScalar('{{ unclosed + expr')).toBe('{{ unclosed + expr');
    expect(formatJinjaSpacingInScalar('{# unclosed comment')).toBe('{# unclosed comment');
    expect(formatJinjaSpacingInScalar("{{ {'a': 1 }}")).toBe("{{ {'a': 1 }}");
  });

  it('skips scalar formatting when binary tilde ~ or numeric dot access foo.0.bar is used', () => {
    expect(formatJinjaSpacingInScalar('{{a~b}}')).toBe('{{a~b}}');
    expect(formatJinjaSpacingInScalar('{{a~b}} {{c+d}}')).toBe('{{a~b}} {{c+d}}');
    expect(formatJinjaSpacingInScalar('{{foo.0.bar}}')).toBe('{{foo.0.bar}}');
    expect(formatJinjaSpacingInScalar('{{foo.0.bar}} {{c+d}}')).toBe('{{foo.0.bar}} {{c+d}}');
    // ~ inside a string literal must NOT trigger the binary tilde skip
    expect(formatJinjaSpacingInScalar("{{path|default('~/dir')}}")).toBe(
      "{{ path | default('~/dir') }}",
    );
    // ~ inside {% raw %} or {# #} must NOT trigger the skip
    expect(formatJinjaSpacingInScalar('{% raw %}{{a~b}}{% endraw %} {{c+d}}')).toBe(
      '{% raw %}{{a~b}}{% endraw %} {{ c + d }}',
    );
    expect(formatJinjaSpacingInScalar('{# a~b #} {{c+d}}')).toBe('{# a~b #} {{ c + d }}');
  });

  it('handles #5102 minus modifier adjacency safely without ever introducing {{{', () => {
    expect(formatJinjaSpacingInScalar("'{ {{- item.limits -}} }'")).toBe(
      "'{ {{- item.limits -}} }'",
    );
    expect(formatJinjaSpacingInScalar("'{ {{-item.limits-}} }'")).toBe("'{ {{- item.limits -}} }'");
    expect(formatJinjaSpacingInScalar("'{{{- item.limits -}} }'")).toBe("'{{{- item.limits -}} }'");
  });

  it('is 100% idempotent and resilient to malformed inputs', () => {
    const samples = [
      '{{var|filter}}',
      "'{{var|default(''a+b'')}}'",
      '"{{var|default(\\"a|b\\")}}"',
      '{%if a==b%}x{%elif c!=d%}y{%else%}z{%endif%}',
      '{{-x-}} {{y -}} {{- z}}',
      "{{ {'a': [1, 2], 'b': arr[0:2]} }}",
      '{% raw %}{{a+b}}{% endraw %} {# c #} {{d+e}}',
      '{{ & }}',
      '{{ (a + b }}',
      '{{ a + }}',
      '{% raw %}{{ unclosed raw',
      '{{ 0xff + 0o755 + 0b101 }}',
      '{{ 1_000_000 * 1.5e-2 }}',
      '"héllo 🚀 {{var|upper}} \\u0041"',
      "{{ {'a': 1}.get('a', 0) }}",
      '{{ res.in if ns.set else fn(from=1) }}',
      '{{ -1 if cond else -2 }}',
      '{{ (a + b)[0].item }}',
    ];
    for (const sample of samples) {
      const once = formatJinjaSpacingInScalar(sample);
      const twice = formatJinjaSpacingInScalar(once);
      expect(twice).toBe(once);
    }

    expect(formatJinjaSpacingInScalar('{{ 0xff+0o755 }}')).toBe('{{ 0xff + 0o755 }}');
    expect(formatJinjaSpacingInScalar('"héllo 🚀 {{var|upper}}"')).toBe(
      '"héllo 🚀 {{ var | upper }}"',
    );
    expect(formatJinjaSpacingInScalar("{{ {'a': 1}.get('a',0) }}")).toBe(
      "{{ {'a': 1}.get('a', 0) }}",
    );
    expect(formatJinjaSpacingInScalar("{{ {'a': 1}.0 }}")).toBe("{{ {'a': 1}.0 }}");
    expect(formatJinjaSpacingInScalar('{{ res.in if ns.set else fn(from=1) }}')).toBe(
      '{{ res.in if ns.set else fn(from=1) }}',
    );
    expect(formatJinjaSpacingInScalar('{{ -1 if cond else -2 }}')).toBe('{{ -1 if cond else -2 }}');
    expect(formatJinjaSpacingInScalar('"{{a+b}}\\n{{c+d}}"')).toBe('"{{ a + b }}\\n{{ c + d }}"');
    expect(formatJinjaSpacingInScalar('"{{a+\\nb}}"')).toBe('"{{a+\\nb}}"');
  });
});
